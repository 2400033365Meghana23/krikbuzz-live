// Database connection pool configuration using node-postgres (pg).
// A connection pool reuses open PostgreSQL connections across requests
// instead of opening and closing a new TCP/TLS connection per query.

require('dotenv').config();
const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing. Set it in backend/.env or environment variables.');
}

// Cloud PostgreSQL providers (Neon, Render, Supabase, Railway, etc.) require SSL.
// rejectUnauthorized: false lets Node accept managed DB certificates without custom CA bundles.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Log unexpected idle-client errors so they are visible instead of failing silently.
pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err);
});

module.exports = pool;
