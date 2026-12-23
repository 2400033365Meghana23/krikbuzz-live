// Match routes: listing matches with scorecards, replaying missed balls, and manual simulation.
// Mounted at /api/matches in src/index.js.

const express = require('express');
const pool = require('../db/pool');
const { authenticate, requireRole } = require('../middleware/auth');
const { buildScorecardSummary, getMatchScorecard, getScorecardsForMatches } = require('../services/scorecard');
const { simulateNextBall } = require('../services/simulator');

const router = express.Router();

// GET /api/matches
// Returns all matches enriched with their current scorecard computed strictly from stored balls.
router.get('/', async (req, res, next) => {
  try {
    const matchRes = await pool.query(
      `SELECT id, title, status, current_innings, current_over, is_demo, created_at
       FROM matches
       ORDER BY is_demo DESC, created_at ASC`
    );

    const matches = matchRes.rows;
    const matchIds = matches.map((m) => m.id);
    const scorecardMap = await getScorecardsForMatches(matchIds);

    const payload = matches.map((match) => ({
      ...match,
      scorecard: scorecardMap.get(match.id) || buildScorecardSummary(null, match.current_innings || 1),
    }));

    return res.json({ matches: payload });
  } catch (err) {
    return next(err);
  }
});

// GET /api/matches/:id/balls?since=<seq>
// Returns { balls: [...] } containing every ball with seq > since in ascending order (since defaults to 0).
router.get('/:id/balls', async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const rawSince = req.query.since;
    const since = rawSince === undefined || rawSince === '' ? 0 : Number(rawSince);

    if (!Number.isInteger(since) || since < 0) {
      return res.status(400).json({ error: 'Query parameter "since" must be a non-negative integer' });
    }

    const matchCheck = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: `Match '${matchId}' not found` });
    }

    const ballsRes = await pool.query(
      `SELECT id, match_id, seq, innings, over_num, ball_in_over, is_legal,
              runs, extras, is_wicket, batter, bowler, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [matchId, since]
    );

    return res.json({ balls: ballsRes.rows });
  } catch (err) {
    return next(err);
  }
});

// POST /api/matches/:id/simulate
// Admin-only trigger to generate, store, and broadcast the next ball for a match.
router.post('/:id/simulate', authenticate, requireRole('admin'), async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const ball = await simulateNextBall(matchId);
    const scorecard = await getMatchScorecard(matchId, ball.innings);

    return res.status(201).json({ ball, scorecard });
  } catch (err) {
    if (err.status === 404) {
      return res.status(404).json({ error: err.message });
    }
    return next(err);
  }
});

module.exports = router;
