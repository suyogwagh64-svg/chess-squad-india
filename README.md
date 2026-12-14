# Chess Squad India

Hop into a lobby with chess players across India, chat while it fills, lock in once 5–6 players are there, and get a private, end-to-end encrypted squad room to share one Chess.com Friends & Family plan.

- **Lobby chat** is sent only to players in that lobby and isn't stored after the squad forms.
- **Squad chat** is encrypted in the browser (ECDH P-256 + AES-GCM). The server stores only ciphertext.
- Nobody signs up: each device gets its own anonymous identity and a fun name like "Saffron Knight 27".

## Run locally
```
npm install
npm start   # http://localhost:3000 (in-memory storage without DATABASE_URL)
```

## Deploy
Render Blueprint in `render.yaml`: one free Node web service plus a free Postgres database (Singapore region).
