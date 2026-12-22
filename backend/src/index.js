// Main entry point for the Krikbuzz Live backend server.
// Responsibilities:
//   1. Load environment variables from backend/.env.
//   2. Configure Express middleware (CORS, JSON body parsing).
//   3. Mount API routes (/api/health, /api/auth).
//   4. Initialize the PostgreSQL schema and seed the 'demo' match.
//   5. Start the HTTP server on PORT (default 4000).

require('dotenv').config();

const http = require('http');
const express = require('express');
const cors = require('cors');

const { initDb } = require('./db/init');
const healthRouter = require('./routes/health');
const authRouter = require('./routes/auth');

const app = express();
const PORT = Number(process.env.PORT) || 4000;

// Enable Cross-Origin Resource Sharing so the React frontend can call this API.
app.use(cors());

// Parse incoming JSON request bodies into req.body.
app.use(express.json());

// Mount feature routers.
app.use('/api/health', healthRouter);
app.use('/api/auth', authRouter);

// Catch-all handler for unknown routes.
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Centralized error handler so unhandled errors return clean JSON instead of HTML stack traces.
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// Wrap Express in a Node http.Server so a WebSocket server (ws) can share the same port later.
const server = http.createServer(app);

async function startServer() {
  try {
    // Ensure database schema exists and 'demo' match is seeded before accepting traffic.
    await initDb();

    server.listen(PORT, () => {
      console.log(`Krikbuzz Live backend listening on http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

startServer();
