// Storage: Postgres when DATABASE_URL is set, otherwise in memory (for local testing).
const url = process.env.DATABASE_URL;
let pool = null;
const mem = { players: new Map(), squads: new Map(), msgs: new Map() };
const cache = { players: new Map(), squads: new Map() };

async function init() {
  if (!url) { console.log("No DATABASE_URL: using in-memory storage"); return; }
  const { Pool } = require("pg");
  const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  const ssl = host.includes(".") && host !== "localhost" ? { rejectUnauthorized: false } : false;
  pool = new Pool({ connectionString: url, ssl, max: 5 });
  await pool.query(`
    create table if not exists players (id text primary key, data jsonb not null);
    create table if not exists squads  (id text primary key, data jsonb not null);
    create table if not exists msgs    (id bigserial primary key, squad text not null, data jsonb not null);
    create index if not exists msgs_squad_idx on msgs (squad, id);
  `);
  console.log("Connected to Postgres");
}

async function getPlayer(id) {
  if (cache.players.has(id)) return cache.players.get(id);
  let p = null;
  if (pool) { const r = await pool.query("select data from players where id=$1", [id]); p = r.rows[0] ? r.rows[0].data : null; }
  else p = mem.players.get(id) || null;
  if (p) cache.players.set(id, p);
  return p;
}
async function savePlayer(p) {
  cache.players.set(p.id, p);
  if (pool) await pool.query("insert into players(id,data) values($1,$2) on conflict(id) do update set data=excluded.data", [p.id, p]);
  else mem.players.set(p.id, p);
}
async function getSquad(id) {
  if (!id) return null;
  if (cache.squads.has(id)) return cache.squads.get(id);
  let s = null;
  if (pool) { const r = await pool.query("select data from squads where id=$1", [id]); s = r.rows[0] ? r.rows[0].data : null; }
  else s = mem.squads.get(id) || null;
  if (s) cache.squads.set(id, s);
  return s;
}
async function saveSquad(s) {
  cache.squads.set(s.id, s);
  if (pool) await pool.query("insert into squads(id,data) values($1,$2) on conflict(id) do update set data=excluded.data", [s.id, s]);
  else mem.squads.set(s.id, s);
}
async function countSquads() {
  if (pool) { const r = await pool.query("select count(*)::int n from squads"); return r.rows[0].n; }
  return mem.squads.size;
}
async function addMsg(squad, m) {
  if (pool) { await pool.query("insert into msgs(squad,data) values($1,$2)", [squad, m]); return; }
  const a = mem.msgs.get(squad) || []; a.push(m); if (a.length > 500) a.shift(); mem.msgs.set(squad, a);
}
async function getMsgs(squad, limit = 200) {
  if (pool) {
    const r = await pool.query("select data from (select id,data from msgs where squad=$1 order by id desc limit $2) t order by id", [squad, limit]);
    return r.rows.map(x => x.data);
  }
  return (mem.msgs.get(squad) || []).slice(-limit);
}

module.exports = { init, getPlayer, savePlayer, getSquad, saveSquad, countSquads, addMsg, getMsgs };
