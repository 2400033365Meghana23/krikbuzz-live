// Startup database initializer:
// 1. Executes src/db/schema.sql to ensure all tables and indexes exist.
// 2. Seeds the default 'demo' match idempotently so it's always available for live demos.

const fs = require('fs');
const path = require('path');
const pool = require('./pool');

async function initDb() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  // Run schema DDL first so all tables exist before seeding.
  await pool.query(schemaSql);

  // Seed the demo match without overwriting it if it already exists.
  await pool.query(
    `INSERT INTO matches (id, title, status, current_innings, current_over, is_demo)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    ['demo', 'Demo T20 Live', 'live', 1, 0, true]
  );

  console.log("Database schema verified and demo match seeded ('demo').");
}

module.exports = { initDb };
