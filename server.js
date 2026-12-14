const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const store = require("./store");

const SIZE = 6, MIN = 5;
const GRACE_MS = 90 * 1000;      // seat kept this long after someone closes the page
const KEY_TIMEOUT_MS = 20 * 1000; // time allowed to create the squad's encryption key

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  next();
});
app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: (res, file) => res.set("Cache-Control", file.endsWith(".html") ? "no-cache" : "public, max-age=600")
}));
app.get("/healthz", (req, res) => res.send("ok"));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 64 * 1024 });

// ---- helpers ---------------------------------------------------------------
const sha = t => crypto.createHash("sha256").update(String(t)).digest("hex");
const rid = (n = 9) => crypto.randomBytes(n).toString("base64url");
const COLOURS = ["Saffron", "Indigo", "Emerald", "Crimson", "Golden", "Teal", "Violet", "Coral", "Silver", "Amber", "Ruby", "Jade"];
const PIECES = ["Pawn", "Knight", "Bishop", "Rook", "Queen", "King"];
const funName = () => `${COLOURS[crypto.randomInt(COLOURS.length)]} ${PIECES[crypto.randomInt(PIECES.length)]} ${crypto.randomInt(10, 100)}`;
const isB64 = (s, max) => typeof s === "string" && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=_-]+$/.test(s);
const validPub = p => p && isB64(p.x, 64) && isB64(p.y, 64);

// ---- live state (lobbies live in memory; squads and messages are stored) ---
const lobbies = new Map();   // id -> { id, members: [uid], locked: Set, chat: [], forming: null }
const lobbyOf = new Map();   // uid -> lobby id
const sockets = new Map();   // uid -> Set(socket)
const grace = new Map();     // uid -> timeout
let squadCount = 0;

function lobbyView(l) {
  return {
    id: l.id,
    forming: !!l.forming,
    members: l.members.map(id => ({ id, name: (store_cache[id] || {}).name || "Player", locked: l.locked.has(id) })),
    chat: l.chat
  };
}
const store_cache = {}; // uid -> player (mirror for names)

function openLobby() {
  for (const l of lobbies.values()) if (!l.forming && l.members.length < SIZE) return l;
  return null;
}
function publicInfo() {
  const l = openLobby();
  let searching = 0; for (const x of lobbies.values()) searching += x.members.length;
  return { open: l ? l.members.length : 0, searching, squads: squadCount };
}
const broadcastPublic = () => io.emit("pub", publicInfo());

async function squadView(s, withMsgs) {
  const v = {
    id: s.id, formedAt: s.formedAt, members: s.members.map(id => ({ id, name: s.names[id] || "Player" })),
    payer: s.payer, price: s.price, link: s.link, kid: s.kid, cpub: s.cpub, wrapped: s.wrapped
  };
  if (withMsgs) v.msgs = await store.getMsgs(s.id);
  return v;
}
async function sendState(uid) {
  const p = await store.getPlayer(uid);
  if (!p) return;
  const lid = lobbyOf.get(uid);
  const s = p.squad ? await store.getSquad(p.squad) : null;
  io.to("u:" + uid).emit("state", {
    me: { id: uid, name: p.name },
    lobby: lid && lobbies.has(lid) ? lobbyView(lobbies.get(lid)) : null,
    squad: s ? await squadView(s, true) : null,
    pub: publicInfo()
  });
}
const sendLobby = l => l.members.forEach(uid => sendState(uid));
function sys(l, text) {
  l.chat.push({ id: rid(), sys: true, text, at: Date.now() });
  if (l.chat.length > 60) l.chat.shift();
}
function joinRoom(uid, room) { (sockets.get(uid) || []).forEach(s => s.join(room)); }
function leaveRoom(uid, room) { (sockets.get(uid) || []).forEach(s => s.leave(room)); }

function removeFromLobby(uid, reason) {
  const lid = lobbyOf.get(uid); if (!lid) return;
  const l = lobbies.get(lid); lobbyOf.delete(uid); leaveRoom(uid, "l:" + lid);
  if (!l) return;
  l.members = l.members.filter(x => x !== uid);
  l.locked.delete(uid);
  if (l.forming) { clearTimeout(l.forming.timer); l.forming = null; }
  if (l.members.length < MIN) l.locked.clear();
  if (!l.members.length) { lobbies.delete(lid); }
  else { sys(l, `${(store_cache[uid] || {}).name || "A player"} ${reason}`); sendLobby(l); }
  sendState(uid); broadcastPublic();
}

// ---- squad formation ---------------------------------------------------------
async function tryForm(l, triggeredBy) {
  if (l.forming || l.members.length < MIN || !l.members.every(id => l.locked.has(id))) return;
  const pubs = l.members.map(id => ({ id, pub: (store_cache[id] || {}).pub }));
  if (pubs.some(x => !validPub(x.pub))) { sys(l, "Someone's encryption key is missing. Please reload the page and lock in again."); l.locked.clear(); sendLobby(l); return; }
  const maker = sockets.has(triggeredBy) ? triggeredBy : l.members.find(id => sockets.has(id));
  if (!maker) return;
  const token = rid();
  l.forming = { token, maker, timer: setTimeout(() => {
    if (!l.forming || l.forming.token !== token) return;
    l.forming = null; l.locked.clear();
    sys(l, "Couldn't create the squad's encryption key. Please lock in again.");
    sendLobby(l);
  }, KEY_TIMEOUT_MS) };
  sys(l, "Everyone locked in. Creating your private squad…");
  sendLobby(l);
  io.to("u:" + maker).emit("genkey", { lobby: l.id, token, pubs: pubs.map(x => x.pub) });
}

async function finishForm(uid, d) {
  const l = lobbies.get(d && d.lobby);
  if (!l || !l.forming || l.forming.token !== d.token || l.forming.maker !== uid) return;
  const w = d.wrapped;
  if (!isB64(d.kid, 40) || !validPub(d.cpub) || !Array.isArray(w) || w.length !== l.members.length ||
      !w.every(x => x && isB64(x.iv, 40) && isB64(x.ct, 200))) return;
  clearTimeout(l.forming.timer);
  const s = {
    id: "s" + rid(8), formedAt: Date.now(), members: l.members.slice(),
    names: Object.fromEntries(l.members.map(id => [id, (store_cache[id] || {}).name || "Player"])),
    payer: null, price: 0, link: "", kid: d.kid, cpub: d.cpub, wrapped: w.map(x => ({ iv: x.iv, ct: x.ct }))
  };
  await store.saveSquad(s);
  squadCount++;
  lobbies.delete(l.id);
  for (const id of s.members) {
    lobbyOf.delete(id); leaveRoom(id, "l:" + l.id); joinRoom(id, "s:" + s.id);
    const p = await store.getPlayer(id); if (p) { p.squad = s.id; await store.savePlayer(p); }
  }
  s.members.forEach(id => sendState(id));
  broadcastPublic();
}

// ---- connections -------------------------------------------------------------
io.use(async (socket, next) => {
  try {
    const { id, token } = socket.handshake.auth || {};
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,40}$/.test(id) || typeof token !== "string" || token.length < 32 || token.length > 100) return next(new Error("bad auth"));
    let p = await store.getPlayer(id);
    if (!p) { p = { id, th: sha(token), name: funName(), pub: null, squad: null, created: Date.now() }; await store.savePlayer(p); }
    else if (p.th !== sha(token)) return next(new Error("bad auth"));
    store_cache[id] = p;
    socket.data.uid = id;
    next();
  } catch (e) { console.error(e); next(new Error("server error")); }
});

function limiter() { let t = Date.now(), tokens = 8; return () => { const n = Date.now(); tokens = Math.min(8, tokens + (n - t) / 1000); t = n; if (tokens < 1) return false; tokens--; return true; }; }

io.on("connection", async socket => {
  const uid = socket.data.uid;
  const ok = limiter();
  if (!sockets.has(uid)) sockets.set(uid, new Set());
  sockets.get(uid).add(socket);
  socket.join("u:" + uid);
  if (grace.has(uid)) { clearTimeout(grace.get(uid)); grace.delete(uid); }
  const lid = lobbyOf.get(uid); if (lid) socket.join("l:" + lid);
  const p0 = await store.getPlayer(uid); if (p0 && p0.squad) socket.join("s:" + p0.squad);
  sendState(uid);

  const on = (ev, fn) => socket.on(ev, async d => { if (!ok()) return; try { await fn(d || {}); } catch (e) { console.error(ev, e); } });

  on("setpub", async d => {
    const p = await store.getPlayer(uid);
    if (!p || !validPub(d.pub) || p.squad) return;
    if (!p.pub || p.pub.x !== d.pub.x || p.pub.y !== d.pub.y) {
      p.pub = { x: d.pub.x, y: d.pub.y }; await store.savePlayer(p); store_cache[uid] = p;
      const l = lobbies.get(lobbyOf.get(uid)); if (l && l.locked.delete(uid)) sendLobby(l);
    }
  });

  on("join", async () => {
    const p = await store.getPlayer(uid);
    if (!p || p.squad || lobbyOf.has(uid) || !validPub(p.pub)) return;
    let l = openLobby();
    if (!l) { l = { id: "l" + rid(6), members: [], locked: new Set(), chat: [], forming: null }; lobbies.set(l.id, l); }
    l.members.push(uid); lobbyOf.set(uid, l.id); joinRoom(uid, "l:" + l.id);
    sys(l, `${p.name} joined`);
    if (l.members.length === MIN) sys(l, `🔔 ${MIN} players are here! Lock in to form your private squad, or wait for a 6th.`);
    if (l.members.length === SIZE) sys(l, "🔔 The lobby is full (6/6). Lock in!");
    sendLobby(l); broadcastPublic();
  });

  on("leave", async () => removeFromLobby(uid, "left"));

  on("lock", async d => {
    const l = lobbies.get(lobbyOf.get(uid));
    if (!l || l.forming || l.members.length < MIN) return;
    if (d.on) l.locked.add(uid); else l.locked.delete(uid);
    sendLobby(l);
    if (d.on) tryForm(l, uid);
  });

  on("lchat", async d => {
    const l = lobbies.get(lobbyOf.get(uid));
    const text = typeof d.text === "string" ? d.text.trim().slice(0, 300) : "";
    if (!l || !text) return;
    const m = { id: rid(), by: uid, name: (store_cache[uid] || {}).name, text, at: Date.now() };
    l.chat.push(m); if (l.chat.length > 60) l.chat.shift();
    io.to("l:" + l.id).emit("lmsg", { lobby: l.id, m });
  });

  on("keyready", async d => finishForm(uid, d));

  const mySquad = async () => { const p = await store.getPlayer(uid); const s = p && p.squad ? await store.getSquad(p.squad) : null; return s && s.members.includes(uid) ? s : null; };
  const pushSquad = async s => { await store.saveSquad(s); s.members.forEach(id => sendState(id)); };

  on("schat", async d => {
    const s = await mySquad(); if (!s) return;
    if (d.kid !== s.kid || !isB64(d.iv, 40) || !isB64(d.ct, 2000)) return;
    const m = { id: rid(), by: uid, kid: d.kid, iv: d.iv, ct: d.ct, at: Date.now() };
    await store.addMsg(s.id, m);
    io.to("s:" + s.id).emit("smsg", { squad: s.id, m });
  });
  on("spay", async d => {
    const s = await mySquad(); if (!s) return;
    if (d.on && !s.payer) s.payer = uid;
    else if (!d.on && s.payer === uid) { s.payer = null; s.price = 0; }
    else return;
    await pushSquad(s);
  });
  on("sprice", async d => {
    const s = await mySquad(); if (!s || s.payer !== uid) return;
    const v = Math.round(Number(d.price)); if (!Number.isFinite(v) || v < 0 || v > 1e6) return;
    s.price = v; await pushSquad(s);
  });
  on("slink", async d => {
    const s = await mySquad(); if (!s) return;
    const v = typeof d.link === "string" ? d.link.trim().slice(0, 300) : "";
    if (v && !/^https:\/\/[^\s<>"']+$/.test(v)) return;
    s.link = v; await pushSquad(s);
  });

  socket.on("disconnect", () => {
    const set = sockets.get(uid); if (set) { set.delete(socket); if (!set.size) sockets.delete(uid); }
    if (!sockets.has(uid) && lobbyOf.has(uid) && !grace.has(uid)) {
      grace.set(uid, setTimeout(() => { grace.delete(uid); if (!sockets.has(uid)) removeFromLobby(uid, "left (closed the page)"); }, GRACE_MS));
    }
  });
});

const PORT = process.env.PORT || 3000;
store.init().then(async () => {
  squadCount = await store.countSquads();
  server.listen(PORT, () => console.log("Chess Squad India listening on " + PORT));
}).catch(e => { console.error("Startup failed", e); process.exit(1); });
