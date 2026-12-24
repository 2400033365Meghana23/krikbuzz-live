// Prediction and leaderboard routes for live cricket matches.
// Mounted at /api/matches in src/index.js:
//   - POST /api/matches/:id/predictions
//   - GET  /api/matches/:id/leaderboard

const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { BUCKETS, isOverLocked, getLeaderboard } = require('../services/predictions');

const router = express.Router();

// Validate request body: innings >= 1, over >= 0 (0-indexed to match balls.over_num), valid bucket.
const createPredictionSchema = z.object({
  innings: z.number().int('innings must be an integer').min(1, 'innings must be >= 1'),
  over: z.number().int('over must be an integer').min(0, 'over must be >= 0'),
  bucket: z.enum(BUCKETS, {
    errorMap: () => ({ message: "bucket must be one of '0-5', '6-10', '11+'" }),
  }),
});

// POST /api/matches/:id/predictions
// Requires Bearer auth. Enforces one prediction per user per over (UNIQUE constraint)
// and locks predictions once the target over has started or completed.
router.post('/:id/predictions', authenticate, async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const parsed = createPredictionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { innings, over, bucket } = parsed.data;

    const matchCheck = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: `Match '${matchId}' not found` });
    }

    // Prevent predictions once the target over has started or completed.
    const lock = await isOverLocked(matchId, innings, over);
    if (lock.locked) {
      return res.status(409).json({ error: lock.reason || 'Predictions are locked for this over' });
    }

    const result = await pool.query(
      `INSERT INTO predictions (match_id, user_id, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, match_id, user_id, innings, over_num, bucket, points, scored, created_at`,
      [matchId, req.user.id, innings, over, bucket]
    );

    const row = result.rows[0];
    return res.status(201).json({
      prediction: {
        ...row,
        over: Number(row.over_num),
      },
    });
  } catch (err) {
    // PostgreSQL error code 23505 = unique_violation (one prediction per user per over).
    if (err.code === '23505') {
      return res.status(409).json({ error: 'You have already submitted a prediction for this over' });
    }
    return next(err);
  }
});

// GET /api/matches/:id/leaderboard
// Returns ranked fans with total prediction points (scoring any newly completed overs first).
router.get('/:id/leaderboard', async (req, res, next) => {
  try {
    const matchId = req.params.id;

    const matchCheck = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: `Match '${matchId}' not found` });
    }

    const leaderboard = await getLeaderboard(matchId);
    return res.json({ match_id: matchId, leaderboard });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
