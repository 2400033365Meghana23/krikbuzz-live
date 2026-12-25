// Fan chat route with sliding-window rate limiting and AI moderation.
// Mounted at /api/matches in src/index.js:
//   - GET  /api/matches/:id/chat?limit=50
//   - POST /api/matches/:id/chat

const express = require('express');
const { z } = require('zod');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { moderateMessage } = require('../services/moderation');
const { broadcastChat } = require('../services/wsHub');

const router = express.Router();

const RATE_LIMIT_MAX_MESSAGES = 5;
const RATE_LIMIT_WINDOW_MS = 10_000;

// In-memory sliding-window buckets keyed by `${matchId}:${userId}`.
// Each value is an array of epoch millisecond timestamps within the last 10 seconds.
const chatRateBuckets = new Map();

const chatBodySchema = z.object({
  text: z.string().trim().min(1, 'Message text cannot be empty').max(500, 'Message is too long (max 500 chars)'),
});

/**
 * Checks and records a chat attempt for (matchId, userId).
 * Allows at most 5 messages per 10 seconds; returns { allowed, retryAfterSeconds }.
 */
function checkRateLimit(matchId, userId, now = Date.now()) {
  const key = `${matchId}:${userId}`;
  const cutoff = now - RATE_LIMIT_WINDOW_MS;

  const recent = (chatRateBuckets.get(key) || []).filter((ts) => ts > cutoff);

  if (recent.length >= RATE_LIMIT_MAX_MESSAGES) {
    chatRateBuckets.set(key, recent);
    const oldest = recent[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  recent.push(now);
  chatRateBuckets.set(key, recent);

  // Light opportunistic cleanup so inactive keys do not accumulate forever.
  if (chatRateBuckets.size > 1000) {
    for (const [k, timestamps] of chatRateBuckets.entries()) {
      const pruned = timestamps.filter((ts) => ts > cutoff);
      if (pruned.length === 0) {
        chatRateBuckets.delete(k);
      } else {
        chatRateBuckets.set(k, pruned);
      }
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

// GET /api/matches/:id/chat?limit=50
// Loads recent persisted chat messages in chronological order for initial UI hydration.
router.get('/:id/chat', async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const rawLimit = Number(req.query.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 50;

    const matchCheck = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: `Match '${matchId}' not found` });
    }

    const result = await pool.query(
      `SELECT id, match_id, user_id, user_name, text, created_at
       FROM (
         SELECT id, match_id, user_id, user_name, text, created_at
         FROM chat_messages
         WHERE match_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2
       ) recent
       ORDER BY created_at ASC, id ASC`,
      [matchId, limit]
    );

    return res.json({ messages: result.rows });
  } catch (err) {
    return next(err);
  }
});

// POST /api/matches/:id/chat
// Requires Bearer auth, enforces 5 msgs / 10s / user / match, moderates via Gemini (with fallback),
// saves approved messages to Postgres, and broadcasts `{ type: "chat", ... }` over WebSocket.
router.post('/:id/chat', authenticate, async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const parsed = chatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { text } = parsed.data;

    const matchCheck = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: `Match '${matchId}' not found` });
    }

    // Enforce rate limit BEFORE moderation so spammers cannot burn Gemini API quota.
    const rate = checkRateLimit(matchId, req.user.id);
    if (!rate.allowed) {
      res.set('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({
        error: 'Rate limit exceeded: max 5 messages per 10 seconds',
      });
    }

    // Run AI moderation (with timeout and keyword fallback).
    const moderation = await moderateMessage(text);
    if (moderation.blocked) {
      // Do NOT save or broadcast blocked messages.
      return res.status(422).json({ error: 'Message blocked by moderation' });
    }

    const result = await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, user_name, text)
       VALUES ($1, $2, $3, $4)
       RETURNING id, match_id, user_id, user_name, text, created_at`,
      [matchId, req.user.id, req.user.name, text]
    );

    const message = result.rows[0];

    // Push live to all connected WebSocket clients subscribed to this match.
    broadcastChat(matchId, message);

    return res.status(201).json({ message });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
module.exports._chatRateBuckets = chatRateBuckets;
