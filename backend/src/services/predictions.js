// Prediction scoring service for over-by-over run forecasts.
//
// Scoring rules:
//   - Buckets: '0-5', '6-10', '11+' (ordered low -> mid -> high).
//   - Exact bucket match:    10 points
//   - Adjacent bucket match:  3 points  ('0-5' <-> '6-10' <-> '11+')
//   - Non-adjacent mismatch:  0 points  ('0-5' vs '11+')
//
// All over completion checks and run totals are derived strictly from `balls` in PostgreSQL.

const pool = require('../db/pool');

const BUCKETS = ['0-5', '6-10', '11+'];
const MAX_WICKETS = 10;

/**
 * Maps total runs scored in an over (runs + extras) to its prediction bucket.
 */
function runsToBucket(totalRuns) {
  const runs = Number(totalRuns) || 0;
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/**
 * Calculates points awarded for a predicted bucket versus the actual bucket.
 */
function scorePrediction(predictedBucket, actualBucket) {
  const predIdx = BUCKETS.indexOf(predictedBucket);
  const actualIdx = BUCKETS.indexOf(actualBucket);

  if (predIdx === -1 || actualIdx === -1) {
    return 0;
  }

  const distance = Math.abs(predIdx - actualIdx);
  if (distance === 0) return 10;
  if (distance === 1) return 3;
  return 0;
}

/**
 * Returns the contiguous latest innings ball slice for a match (same gaps-and-islands
 * concept as scorecard.js so demo wrap-arounds from innings 2 -> 1 stay isolated).
 */
async function getCurrentInningsBalls(matchId, client = pool) {
  const res = await client.query(
    `WITH ordered AS (
       SELECT
         seq, innings, over_num, is_legal, runs, extras, is_wicket,
         CASE
           WHEN LAG(innings) OVER (ORDER BY seq) IS DISTINCT FROM innings
             THEN 1
           ELSE 0
         END AS is_new_innings
       FROM balls
       WHERE match_id = $1
     ),
     grouped AS (
       SELECT *,
         SUM(is_new_innings) OVER (ORDER BY seq) AS innings_group
       FROM ordered
     ),
     latest_group AS (
       SELECT MAX(innings_group) AS current_group FROM grouped
     )
     SELECT g.seq, g.innings, g.over_num, g.is_legal, g.runs, g.extras, g.is_wicket
     FROM grouped g
     JOIN latest_group lg ON lg.current_group = g.innings_group
     ORDER BY g.seq ASC`,
    [matchId]
  );

  return res.rows;
}

/**
 * Checks whether predicting (innings, overNum) must be locked because that over
 * has already started (at least 1 ball bowled, legal or extra) or completed.
 *
 * Returns { locked: boolean, reason?: string }.
 */
async function isOverLocked(matchId, innings, overNum, client = pool) {
  const currentBalls = await getCurrentInningsBalls(matchId, client);

  if (currentBalls.length === 0) {
    // Match has not bowled a single delivery yet; all overs are open.
    return { locked: false };
  }

  const currentInnings = Number(currentBalls[0].innings);

  // Earlier innings have already finished.
  if (innings < currentInnings) {
    return { locked: true, reason: `Innings ${innings} has already completed` };
  }

  // Future innings have not started yet; overs are open for prediction.
  if (innings > currentInnings) {
    return { locked: false };
  }

  // Same innings: lock if any delivery (legal or wide/no-ball) has occurred at or past this over.
  const hasBallInOrPastOver = currentBalls.some((b) => Number(b.over_num) >= overNum);
  if (hasBallInOrPastOver) {
    return { locked: true, reason: `Over ${overNum} of innings ${innings} has already started or completed` };
  }

  return { locked: false };
}

/**
 * Finds all completed overs for `matchId` and scores any unscored predictions for them.
 * An over is completed once 6 legal deliveries are bowled OR the innings reaches 10 wickets.
 *
 * Safe to call repeatedly: only updates rows where `scored = FALSE`.
 * Returns the number of prediction rows scored in this run.
 */
async function scoreCompletedOvers(matchId, client = pool) {
  // Check if there are any unscored predictions first to avoid unnecessary work.
  const pendingRes = await client.query(
    `SELECT DISTINCT innings, over_num
     FROM predictions
     WHERE match_id = $1 AND scored = FALSE`,
    [matchId]
  );

  if (pendingRes.rows.length === 0) {
    return 0;
  }

  // Aggregate per-over stats strictly from the latest contiguous innings cycle in `balls`,
  // while also knowing which overs completed in earlier innings of the same match.
  const oversRes = await client.query(
    `WITH ordered AS (
       SELECT
         seq, innings, over_num, is_legal, runs, extras, is_wicket,
         CASE
           WHEN LAG(innings) OVER (ORDER BY seq) IS DISTINCT FROM innings
             THEN 1
           ELSE 0
         END AS is_new_innings
       FROM balls
       WHERE match_id = $1
     ),
     grouped AS (
       SELECT *,
         SUM(is_new_innings) OVER (ORDER BY seq) AS innings_group
       FROM ordered
     ),
     per_over AS (
       SELECT
         innings_group,
         innings,
         over_num,
         SUM(runs + extras)::int AS total_runs,
         SUM(CASE WHEN is_legal THEN 1 ELSE 0 END)::int AS legal_balls,
         SUM(CASE WHEN is_wicket THEN 1 ELSE 0 END)::int AS wickets_in_over,
         MAX(seq)::int AS last_seq
       FROM grouped
       GROUP BY innings_group, innings, over_num
     ),
     innings_wickets AS (
       SELECT
         innings_group,
         SUM(wickets_in_over)::int AS total_wickets,
         MAX(over_num)::int AS max_over_num
       FROM per_over
       GROUP BY innings_group
     )
     SELECT
       po.innings,
       po.over_num,
       po.total_runs,
       po.legal_balls,
       iw.total_wickets,
       iw.max_over_num,
       po.last_seq
     FROM per_over po
     JOIN innings_wickets iw ON iw.innings_group = po.innings_group
     WHERE po.legal_balls >= 6
        OR (iw.total_wickets >= $2 AND po.over_num = iw.max_over_num)
     ORDER BY po.last_seq DESC`,
    [matchId, MAX_WICKETS]
  );

  // Use the most recent completed entry for each (innings, over_num) pair.
  const completedMap = new Map();
  for (const row of oversRes.rows) {
    const key = `${row.innings}:${row.over_num}`;
    if (!completedMap.has(key)) {
      completedMap.set(key, Number(row.total_runs));
    }
  }

  let updatedCount = 0;

  for (const pending of pendingRes.rows) {
    const innings = Number(pending.innings);
    const overNum = Number(pending.over_num);
    const key = `${innings}:${overNum}`;

    if (!completedMap.has(key)) {
      continue;
    }

    const actualBucket = runsToBucket(completedMap.get(key));

    // Fetch all unscored predictions for this completed over and update points atomically.
    const predsRes = await client.query(
      `SELECT id, bucket
       FROM predictions
       WHERE match_id = $1 AND innings = $2 AND over_num = $3 AND scored = FALSE`,
      [matchId, innings, overNum]
    );

    for (const pred of predsRes.rows) {
      const points = scorePrediction(pred.bucket, actualBucket);
      const upd = await client.query(
        `UPDATE predictions
         SET points = $1, scored = TRUE
         WHERE id = $2 AND scored = FALSE`,
        [points, pred.id]
      );
      updatedCount += upd.rowCount || 0;
    }
  }

  return updatedCount;
}

/**
 * Returns ranked fans for `matchId` ordered by total prediction points descending.
 * Runs `scoreCompletedOvers` first so standings are always up to date.
 */
async function getLeaderboard(matchId, client = pool) {
  await scoreCompletedOvers(matchId, client);

  const result = await client.query(
    `SELECT
       p.user_id,
       u.name AS user_name,
       COALESCE(SUM(p.points), 0)::int AS total_points,
       COUNT(p.id)::int AS total_predictions,
       COALESCE(SUM(CASE WHEN p.scored THEN 1 ELSE 0 END), 0)::int AS scored_predictions
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY p.user_id, u.name
     ORDER BY total_points DESC, scored_predictions DESC, u.name ASC`,
    [matchId]
  );

  // Assign competition ranking so tied fans share the same rank.
  let prevPoints = null;
  let prevRank = 0;

  return result.rows.map((row, idx) => {
    const totalPoints = Number(row.total_points) || 0;
    const rank = prevPoints !== null && totalPoints === prevPoints ? prevRank : idx + 1;
    prevPoints = totalPoints;
    prevRank = rank;

    return {
      rank,
      user_id: row.user_id,
      user_name: row.user_name,
      total_points: totalPoints,
      total_predictions: Number(row.total_predictions) || 0,
      scored_predictions: Number(row.scored_predictions) || 0,
    };
  });
}

module.exports = {
  BUCKETS,
  runsToBucket,
  scorePrediction,
  isOverLocked,
  scoreCompletedOvers,
  getLeaderboard,
};
