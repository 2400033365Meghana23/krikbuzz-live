// Scorecard service: computes live match totals strictly from rows stored in the `balls` table.
// Zero in-memory score counters are used, so restarts or crashes never cause score drift.

const pool = require('../db/pool');

/**
 * Formats legal deliveries into standard cricket over notation (e.g., 8 -> "1.2", 12 -> "2.0").
 */
function formatOvers(legalBalls) {
  const safeBalls = Math.max(0, Number(legalBalls) || 0);
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsInOver = safeBalls % 6;
  return `${completedOvers}.${ballsInOver}`;
}

/**
 * Formats a raw aggregate row into the API scorecard summary shape.
 */
function buildScorecardSummary(row, fallbackInnings = 1) {
  const runs = Number(row?.runs) || 0;
  const wickets = Number(row?.wickets) || 0;
  const legalBalls = Number(row?.legal_balls) || 0;
  const innings = Number(row?.innings) || Number(fallbackInnings) || 1;
  const lastSeq = Number(row?.last_seq) || 0;

  // Cricket run rate is runs scored per 6 legal balls.
  const runRate = legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0;

  return {
    innings,
    runs,
    wickets,
    legal_balls: legalBalls,
    overs: formatOvers(legalBalls),
    run_rate: runRate,
    last_seq: lastSeq,
  };
}

/**
 * Computes scorecards for many matches in a single SQL query (avoids N+1 queries).
 *
 * Uses a gaps-and-islands window function over `seq` so:
 *   - Normally, all stored balls of the current innings are aggregated.
 *   - When the always-live demo match loops from innings 2 back to innings 1,
 *     only the contiguous latest innings run is totaled (while keeping monotonic `seq`).
 *
 * Returns a Map<matchId, scorecardSummary>.
 */
async function getScorecardsForMatches(matchIds, client = pool) {
  const map = new Map();
  if (!matchIds || matchIds.length === 0) {
    return map;
  }

  const result = await client.query(
    `WITH ordered AS (
       SELECT
         match_id,
         seq,
         innings,
         is_legal,
         runs,
         extras,
         is_wicket,
         CASE
           WHEN LAG(innings) OVER (PARTITION BY match_id ORDER BY seq) IS DISTINCT FROM innings
             THEN 1
           ELSE 0
         END AS is_new_innings
       FROM balls
       WHERE match_id = ANY($1::text[])
     ),
     grouped AS (
       SELECT
         match_id,
         seq,
         innings,
         is_legal,
         runs,
         extras,
         is_wicket,
         SUM(is_new_innings) OVER (PARTITION BY match_id ORDER BY seq) AS innings_group
       FROM ordered
     ),
     latest_group AS (
       SELECT match_id, MAX(innings_group) AS current_group
       FROM grouped
       GROUP BY match_id
     )
     SELECT
       g.match_id,
       MAX(g.innings)::int AS innings,
       COALESCE(SUM(g.runs + g.extras), 0)::int AS runs,
       COALESCE(SUM(CASE WHEN g.is_wicket THEN 1 ELSE 0 END), 0)::int AS wickets,
       COALESCE(SUM(CASE WHEN g.is_legal THEN 1 ELSE 0 END), 0)::int AS legal_balls,
       MAX(g.seq)::int AS last_seq
     FROM grouped g
     JOIN latest_group lg
       ON lg.match_id = g.match_id
      AND lg.current_group = g.innings_group
     GROUP BY g.match_id`,
    [matchIds]
  );

  for (const row of result.rows) {
    map.set(row.match_id, buildScorecardSummary(row));
  }

  return map;
}

/**
 * Computes the current scorecard summary for a single match strictly from PostgreSQL.
 */
async function getMatchScorecard(matchId, fallbackInnings = 1, client = pool) {
  const map = await getScorecardsForMatches([matchId], client);
  return map.get(matchId) || buildScorecardSummary(null, fallbackInnings);
}

module.exports = {
  formatOvers,
  buildScorecardSummary,
  getScorecardsForMatches,
  getMatchScorecard,
};
