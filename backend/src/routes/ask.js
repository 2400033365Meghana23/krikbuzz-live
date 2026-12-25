// Grounded AI Q&A route.
// Mounted at /api/matches in src/index.js:
//   - POST /api/matches/:id/ask

const express = require('express');
const { z } = require('zod');
const { authenticate } = require('../middleware/auth');
const { answerMatchQuestion } = require('../services/ai');

const router = express.Router();

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Question cannot be empty')
    .max(300, 'Question is too long (max 300 characters)'),
});

// POST /api/matches/:id/ask { question }
// Requires Bearer auth. Answers strictly from stored PostgreSQL match/ball/scorecard data.
router.post('/:id/ask', authenticate, async (req, res, next) => {
  try {
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const result = await answerMatchQuestion(req.params.id, parsed.data.question);
    return res.json(result);
  } catch (err) {
    if (err.status === 404) {
      return res.status(404).json({ error: err.message });
    }
    return next(err);
  }
});

module.exports = router;
