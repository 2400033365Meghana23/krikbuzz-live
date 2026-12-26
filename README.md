# Krikbuzz Live

Live cricket match centre with AI for India AI Open Round 2 — real-time ball-by-ball replay, over-bucket predictions, moderated live chat, and grounded AI commentary/Q&A.

## Status
- [x] Step 1–4: Repo initialized, PostgreSQL schema, `demo` seed, Bearer auth & roles
- [x] Step 5: Scorecard service, monotonic simulator & WebSocket replay (`since=<lastSeq>`)
- [x] Step 6: Predictions (`10/3/0`), leaderboard & rate-limited moderated chat
- [x] Step 7: Grounded AI (`/ask` + non-blocking commentary) & mobile-first React/Vite UI
- [ ] Deployment (live links pending)

## Tech Stack
- **Backend:** Node.js, Express, `ws`, PostgreSQL (Neon), `zod`, `jsonwebtoken`, `bcryptjs`
- **Frontend:** React 18, Vite 6 (mobile-first responsive UI)
- **AI:** Gemini API (`gemini-2.0-flash` by default) for non-blocking ball commentary, chat moderation, and grounded `/ask` Q&A — all with timeouts and safe deterministic fallbacks

## Environment Variables
Do **not** commit real secrets or `.env` files.

### Backend (`backend/.env`)
| Variable | Required | Description |
|---|---|---|
| `PORT` | No | HTTP + WS server port (default `4000`) |
| `DATABASE_URL` | Yes | PostgreSQL connection string (SSL enabled with `rejectUnauthorized: false`) |
| `JWT_SECRET` | Yes | Secret used to sign and verify Bearer JWTs |
| `ADMIN_EMAIL` | No | Email that receives the `admin` role on signup (others receive `fan`) |
| `GEMINI_API_KEY` | No | Gemini API key; if omitted or unreachable, safe fallback logic is used |
| `GEMINI_MODEL` | No | Gemini model override (default `gemini-2.0-flash`) |

### Frontend (`frontend/.env` — optional for production builds)
| Variable | Required | Description |
|---|---|---|
| `VITE_API_URL` | No | Deployed backend base URL (e.g. `https://krikbuzz-api.onrender.com`). Leave unset locally to use Vite's `/api` proxy |
| `VITE_WS_URL` | No | Deployed WebSocket base URL (e.g. `wss://krikbuzz-api.onrender.com`). Leave unset locally to use Vite's `/ws` proxy |

## Local Setup
1. **Backend**
   ```powershell
   cd krikbuzz-live/backend
   npm install
   # Copy ../.env.example to .env and fill in your local values
   npm run dev
   ```
   On startup, the backend runs `src/db/schema.sql`, idempotently seeds match `'demo'` (`Demo T20 Live`), attaches WebSockets at `/ws`, and starts emitting a delivery every 3 seconds.

2. **Frontend** (in a second terminal)
   ```powershell
   cd krikbuzz-live/frontend
   npm install
   npm run dev
   ```
   Open `http://localhost:5173`. Vite proxies `/api` and `/ws` directly to `http://localhost:4000`.

## API & WebSocket Endpoints

### REST API
| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/health` | Public | Liveness check returning `{ "status": "ok" }` |
| `POST` | `/api/auth/signup` | Public | Create user (`{ email, password, name }`), returns `{ token, user }` |
| `POST` | `/api/auth/login` | Public | Authenticate (`{ email, password }`), returns `{ token, user }` |
| `GET` | `/api/matches` | Public | List matches with scorecard computed strictly from `balls` |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | Fetch balls with `seq > since` ascending (`since` defaults to `0`) |
| `POST` | `/api/matches/:id/simulate` | Bearer (`admin`) | Trigger the next delivery manually |
| `POST` | `/api/matches/:id/predictions` | Bearer | Submit `{ innings, over, bucket }` (`'0-5'`, `'6-10'`, `'11+'`) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Score completed overs and return ranked fans |
| `GET` | `/api/matches/:id/chat?limit=50` | Public | Fetch recent chat history in chronological order |
| `POST` | `/api/matches/:id/chat` | Bearer | Rate-limited (5/10s) & moderated chat (`422` blocked, `429` throttled) |
| `POST` | `/api/matches/:id/ask` | Bearer | Grounded Q&A strictly from PostgreSQL match/ball/scorecard data |

### WebSocket
Connect to:
```text
ws://<host>/ws?matchId=<id>&since=<lastSeq>
```
Frame types emitted by the server:
- `{"type": "ball", "matchId": "...", "seq": 12, ...}` — replayed in order for all `seq > since`, then pushed live
- `{"type": "commentary", "matchId": "...", "seq": 12, "commentary": "...", "source": "gemini"}` — async AI commentary upgrade for an already-sent ball
- `{"type": "chat", "matchId": "...", "id": 5, "user_id": 1, "user_name": "...", "text": "...", "created_at": "..."}` — live approved fan chat message

## Deployment Notes
- **Backend (Render):** Use [backend/render.yaml](backend/render.yaml) (set `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, and `GEMINI_API_KEY` in Render dashboard; health check `/api/health`).
- **Frontend (Vercel):** Deploy `frontend/` with [frontend/vercel.json](frontend/vercel.json) for SPA fallback rewrites, and configure `VITE_API_URL` / `VITE_WS_URL` to point at your Render backend URL.

   ```
   On startup, the backend runs `src/db/schema.sql`, idempotently seeds match `'demo'` (`Demo T20 Live`), attaches WebSockets at `/ws`, and starts emitting a delivery every 3 seconds.

2. **Frontend** (in a second terminal)
   ```powershell
   cd krikbuzz-live/frontend
   npm install
   npm run dev
   ```
   Open `http://localhost:5173`. Vite proxies `/api` and `/ws` directly to `http://localhost:4000`.

## API & WebSocket Endpoints

### REST API
| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/health` | Public | Liveness check returning `{ "status": "ok" }` |
| `POST` | `/api/auth/signup` | Public | Create user (`{ email, password, name }`), returns `{ token, user }` |
| `POST` | `/api/auth/login` | Public | Authenticate (`{ email, password }`), returns `{ token, user }` |
| `GET` | `/api/matches` | Public | List matches with scorecard computed strictly from `balls` |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | Fetch balls with `seq > since` ascending (`since` defaults to `0`) |
| `POST` | `/api/matches/:id/simulate` | Bearer (`admin`) | Trigger the next delivery manually |
| `POST` | `/api/matches/:id/predictions` | Bearer | Submit `{ innings, over, bucket }` (`'0-5'`, `'6-10'`, `'11+'`) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Score completed overs and return ranked fans |
| `GET` | `/api/matches/:id/chat?limit=50` | Public | Fetch recent chat history in chronological order |
| `POST` | `/api/matches/:id/chat` | Bearer | Rate-limited (5/10s) & moderated chat (`422` blocked, `429` throttled) |
| `POST` | `/api/matches/:id/ask` | Bearer | Grounded Q&A strictly from PostgreSQL match/ball/scorecard data |

### WebSocket
Connect to:
```text
ws://<host>/ws?matchId=<id>&since=<lastSeq>
```
Frame types emitted by the server:
- `{"type": "ball", "matchId": "...", "seq": 12, ...}` — replayed in order for all `seq > since`, then pushed live
- `{"type": "commentary", "matchId": "...", "seq": 12, "commentary": "...", "source": "gemini"}` — async AI commentary upgrade for an already-sent ball
- `{"type": "chat", "matchId": "...", "id": 5, "user_id": 1, "user_name": "...", "text": "...", "created_at": "..."}` — live approved fan chat message

## Deployment Notes
- **Backend (Render):** Use [backend/render.yaml](backend/render.yaml) (set `DATABASE_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, and `GEMINI_API_KEY` in Render dashboard; health check `/api/health`).
- **Frontend (Vercel):** Deploy `frontend/` with [frontend/vercel.json](frontend/vercel.json) for SPA fallback rewrites, and configure `VITE_API_URL` / `VITE_WS_URL` to point at your Render backend URL.