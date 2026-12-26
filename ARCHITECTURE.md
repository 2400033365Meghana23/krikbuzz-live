# Architecture — Krikbuzz Live

## System Overview
Krikbuzz Live is a real-time cricket match-tracking application built on a Node.js/Express backend, a native `ws` WebSocket hub, a Neon PostgreSQL database, a mobile-first React/Vite frontend, and the Gemini API.

```text
React / Vite (Mobile-First UI)
  ├── REST + Bearer Auth ──────────▶ Express API (/api/health, /api/auth, /api/matches,
  │                                               /predictions, /leaderboard, /chat, /ask)
  └── WebSocket (/ws?matchId&since) ◀─ WS Hub (wsHub.js) on shared http.Server
                                          │
                  ┌───────────────────────┼───────────────────────┐
                  ▼                       ▼                       ▼
          Neon PostgreSQL         Match Simulator         Gemini API (async)
       (users, matches, balls,    (monotonic seq,      (commentary enrichment,
        predictions, chat)        scorecard, scoring)    moderation, /ask)
```

## 1. Monotonic `seq` Simulator (`backend/src/services/simulator.js`)
- Runs an always-live background loop for match id `'demo'` emitting 1 realistic weighted T20 delivery every **3 seconds** (`startDemoSimulator(3000)`).
- Exposes `simulateNextBall(matchId)` for admin manual triggers (`POST /api/matches/:id/simulate`).
- Loops endlessly across overs (`0..19`) and innings (`1 -> 2 -> 1`), rolling over when 20 overs or 10 wickets are reached.
- Keeps `seq` strictly monotonically increasing forever (`last_seq + 1`), backed by `UNIQUE(match_id, seq)` in PostgreSQL.
- **Concurrency safety:**
  - In-process per-match promise mutex (`matchLocks`) serializes rapid triggers inside the Node process.
  - PostgreSQL transaction (`BEGIN` → `SELECT ... FROM matches WHERE id = $1 FOR UPDATE` → `INSERT INTO balls` → `UPDATE matches` → `COMMIT`) serializes multi-process writes.
  - Live broadcast runs **only after `COMMIT`**, ensuring any client reading PostgreSQL during reconnect can always see the committed `seq`.
- **Single source of truth scorecard (`scorecard.js`):** runs, wickets, legal overs (`"1.2"`), and run rate are computed strictly from stored `balls` using a gaps-and-islands window query over `seq` so infinite demo wrap-arounds never mix cycles.

## 2. Gap-Free & Duplicate-Free WebSocket Replay (`backend/src/services/wsHub.js`)
Clients connect to `/ws?matchId=<id>&since=<lastSeq>` on the same `http.Server` port as Express.

A naive implementation that queries missed rows *first* and subscribes *after* loses balls broadcast during the async DB query (**gaps**). Subscribing first without sequence tracking delivers overlapping balls twice (**duplicates**).

`wsHub.js` eliminates both using a 3-step per-client handshake:
1. **Subscribe first:** Register the client immediately in `matchClients` with `replaying: true`, `lastSentSeq: since`, and `buffer: []`. Any live `broadcastBall` arriving while the DB query is in flight is pushed into `client.buffer`.
2. **Replay from Postgres:** Query `balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC` and send each row while advancing `client.lastSentSeq`.
3. **Merge & flip to live:** Sort `client.buffer` by `seq ASC`, send only frames with `frame.seq > client.lastSentSeq`, then set `client.replaying = false`.

On the frontend (`App.jsx`), `lastSeqRef.current` tracks the highest seen `seq`. Disconnects trigger capped exponential-backoff reconnects (`1s → 2s → 4s → 5s`) with `since=<lastSeqRef.current>`, and incoming frames are deduplicated by `seq`.

## 3. Predictions & `10 / 3 / 0` Scoring (`backend/src/services/predictions.js`)
- Authenticated fans predict total runs (`runs + extras`) in an upcoming over using three ordered buckets: `'0-5'`, `'6-10'`, `'11+'`.
- Enforces:
  - One prediction per user per over via `UNIQUE(match_id, user_id, innings, over_num)` (`409` on duplicate).
  - **Over lock** via `isOverLocked`: locks as soon as **any** delivery (legal or wide/no-ball) exists in or past that over in the current innings cycle (`409`).
- **Scoring matrix** (applied once an over reaches 6 legal balls or the innings ends at 10 wickets):
  - Exact bucket match → **10 points**
  - Adjacent bucket match (`'0-5' <-> '6-10' <-> '11+'`) → **3 points**
  - Otherwise (`'0-5'` vs `'11+'`) → **0 points**
- `scoreCompletedOvers` only updates rows where `scored = FALSE` (100% idempotent). It runs automatically after each simulated ball and again before serving `GET /api/matches/:id/leaderboard`.
- Leaderboard assigns competition ranking so tied fans share the same rank.

## 4. Rate-Limited & Moderated Fan Chat (`routes/chat.js`, `services/moderation.js`)
- `GET /api/matches/:id/chat?limit=50` hydrates recent history on page load.
- `POST /api/matches/:id/chat` executes a strict pipeline:
  1. Bearer auth check + `zod` validation (`1–500` chars).
  2. **Sliding-window rate limit:** max **5 messages per 10 seconds per user per match** (`429` + `Retry-After`). Runs *before* moderation so spammers cannot burn Gemini quota.
  3. **AI moderation (`moderation.js`):** calls Gemini with a `4000ms` `AbortController` timeout and checks safety blocks + JSON `{ blocked, reason }`. If the key is absent, errors, or times out, falls back to a word-boundary keyword filter (with basic leetspeak normalization).
  4. Blocked messages are **not** saved or broadcast and return HTTP `422` `{ "error": "Message blocked by moderation" }`.
  5. Approved messages persist in `chat_messages` and broadcast immediately as `{ "type": "chat", ... }` without touching `client.lastSentSeq`.

## 5. Non-Blocking AI Ball Commentary (`backend/src/services/ai.js`)
- After `simulator.js` commits a delivery and broadcasts `{ type: "ball", seq, ... }`, it triggers `enrichBallCommentaryAsync(matchId, ball, scorecard)` fire-and-forget.
- The simulator loop and WebSocket ball push **never wait** on Gemini latency (and never crash if Gemini fails).
- When Gemini returns a grounded 1-sentence commentary within the `4000ms` timeout:
  - Updates `balls.commentary` in PostgreSQL.
  - Broadcasts `{ "type": "commentary", "matchId", "seq", "commentary", "source": "gemini" }`.
- Connected clients patch that ball's text in place and show a subtle `AI` badge without duplicating the ball row.

## 6. Grounded `/ask` Q&A (`routes/ask.js`, `services/ai.js`)
- `POST /api/matches/:id/ask` (Bearer auth required) loads strictly grounded match context from PostgreSQL:
  - Match metadata (`id`, `title`, `status`)
  - Current scorecard (`innings`, `runs`, `wickets`, `legal_balls`, `overs`, `run_rate`, `last_seq`)
  - Aggregated current-innings batter and bowler stats
  - Last 12 deliveries (`seq`, over, batter, bowler, runs/extras/wicket, commentary)
- Instructs Gemini (`temperature: 0.1`, `5000ms` timeout) to answer **only** from that JSON and explicitly refuse unsupported topics (toss, venue, weather, umpires, injuries, career records, predictions) without inventing stats.
- Deterministic fallback answers core live stats directly from the Postgres context and explicitly replies that stored match data is unavailable for unsupported questions.
- Returns `{ answer, source: "gemini" | "fallback", grounded_at_seq, scorecard }`.
