// Grounded AI service for Krikbuzz Live:
//   1. Non-blocking per-ball AI commentary (Gemini API with safe fallback).
//      Runs asynchronously AFTER a ball is committed and broadcast so it NEVER blocks
//      the simulator tick or WebSocket delivery latency.
//   2. Grounded match Q&A (`answerMatchQuestion`):
//      Answers fan questions strictly from PostgreSQL match, scorecard, batter/bowler,
//      and recent ball data. Explicitly states when data is missing or unsupported
//      instead of inventing stats.

const pool = require('../db/pool');
const { getMatchScorecard, formatOvers } = require('./scorecard');
const { broadcastCommentary } = require('./wsHub');

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const COMMENTARY_TIMEOUT_MS = 4000;
const ASK_TIMEOUT_MS = 5000;

function hasUsableGeminiKey() {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  return Boolean(key && key !== 'replace_with_gemini_key');
}

/**
 * Shared low-level helper to call Gemini generateContent with an AbortController timeout.
 * Returns the trimmed text response, or null on any HTTP/timeout/parse failure.
 */
async function callGeminiText(prompt, { timeoutMs = 4500, temperature = 0.2, maxOutputTokens = 180 } = {}) {
  if (!hasUsableGeminiKey()) {
    return null;
  }

  const apiKey = process.env.GEMINI_API_KEY.trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const endpoint =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_GEMINI_MODEL)}` +
      `:generateContent?key=${encodeURIComponent(apiKey)}`;

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature,
          maxOutputTokens,
        },
      }),
    });

    if (!response.ok) {
      console.warn(`Gemini AI returned HTTP ${response.status}; using safe fallback.`);
      return null;
    }

    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  } catch (err) {
    if (err.name === 'AbortError') {
      console.warn(`Gemini AI timed out after ${timeoutMs}ms; using safe fallback.`);
    } else {
      console.warn('Gemini AI request failed; using safe fallback:', err.message);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generates an energetic 1-sentence grounded commentary line for a single delivery.
 * Returns { commentary, source: 'gemini' | 'fallback' }.
 */
async function generateAiBallCommentary(ball, scorecard) {
  const prompt = [
    'You are a crisp live T20 cricket commentator.',
    'Write EXACTLY ONE energetic sentence of commentary (max 24 words) using ONLY these facts.',
    'Do not invent stadium names, crowd size, injuries, or historical records.',
    '',
    `Delivery facts: ${JSON.stringify({
      over: `${ball.over_num}.${ball.ball_in_over}`,
      innings: ball.innings,
      batter: ball.batter,
      bowler: ball.bowler,
      runs: ball.runs,
      extras: ball.extras,
      is_legal: ball.is_legal,
      is_wicket: ball.is_wicket,
      score: `${scorecard.runs}/${scorecard.wickets} (${scorecard.overs} ov, RR ${scorecard.run_rate})`,
    })}`,
  ].join('\n');

  const text = await callGeminiText(prompt, {
    timeoutMs: COMMENTARY_TIMEOUT_MS,
    temperature: 0.6,
    maxOutputTokens: 70,
  });

  if (!text) {
    return { commentary: ball.commentary, source: 'fallback' };
  }

  return {
    commentary: text.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim(),
    source: 'gemini',
  };
}

/**
 * Fire-and-forget wrapper called by simulator.js AFTER `broadcastBall`.
 * Never throws and never delays the simulator loop or WebSocket ball delivery.
 */
function enrichBallCommentaryAsync(matchId, ball, scorecard) {
  if (!hasUsableGeminiKey()) {
    return;
  }

  (async () => {
    try {
      const result = await generateAiBallCommentary(ball, scorecard);
      if (result.source !== 'gemini' || !result.commentary) {
        return;
      }

      await pool.query(
        `UPDATE balls SET commentary = $2 WHERE id = $1`,
        [ball.id, result.commentary]
      );

      broadcastCommentary(matchId, {
        seq: Number(ball.seq),
        commentary: result.commentary,
        source: result.source,
      });
    } catch (err) {
      // Swallow errors so background commentary enrichment never affects live play.
      console.warn(`Non-blocking AI commentary failed for seq ${ball.seq}:`, err.message);
    }
  })();
}

/**
 * Loads strictly grounded match facts from PostgreSQL for answering fan questions.
 */
async function loadGroundedMatchContext(matchId) {
  const matchRes = await pool.query(
    `SELECT id, title, status, current_innings, current_over, is_demo
     FROM matches
     WHERE id = $1`,
    [matchId]
  );

  if (matchRes.rows.length === 0) {
    return null;
  }

  const match = matchRes.rows[0];
  const scorecard = await getMatchScorecard(matchId, match.current_innings || 1);

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total_balls FROM balls WHERE match_id = $1`,
    [matchId]
  );
  const totalBallsStored = Number(countRes.rows[0]?.total_balls) || 0;

  // Fetch latest contiguous innings balls to compute accurate batter & bowler figures.
  const inningsBallsRes = await pool.query(
    `WITH ordered AS (
       SELECT
         seq, innings, over_num, ball_in_over, is_legal, runs, extras, is_wicket,
         batter, bowler, commentary,
         CASE
           WHEN LAG(innings) OVER (ORDER BY seq) IS DISTINCT FROM innings
             THEN 1
           ELSE 0
         END AS is_new_innings
       FROM balls
       WHERE match_id = $1
     ),
     grouped AS (
       SELECT *, SUM(is_new_innings) OVER (ORDER BY seq) AS innings_group
       FROM ordered
     ),
     latest_group AS (
       SELECT MAX(innings_group) AS current_group FROM grouped
     )
     SELECT g.seq, g.innings, g.over_num, g.ball_in_over, g.is_legal,
            g.runs, g.extras, g.is_wicket, g.batter, g.bowler, g.commentary
     FROM grouped g
     JOIN latest_group lg ON lg.current_group = g.innings_group
     ORDER BY g.seq ASC`,
    [matchId]
  );

  const inningsBalls = inningsBallsRes.rows;

  const batterMap = new Map();
  const bowlerMap = new Map();

  for (const b of inningsBalls) {
    const batterName = b.batter || 'Unknown';
    if (!batterMap.has(batterName)) {
      batterMap.set(batterName, { name: batterName, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
    }
    const bat = batterMap.get(batterName);
    bat.runs += Number(b.runs) || 0;
    if (b.is_legal) bat.balls += 1;
    if (Number(b.runs) === 4) bat.fours += 1;
    if (Number(b.runs) === 6) bat.sixes += 1;
    if (b.is_wicket) bat.out = true;

    const bowlerName = b.bowler || 'Unknown';
    if (!bowlerMap.has(bowlerName)) {
      bowlerMap.set(bowlerName, { name: bowlerName, legal_balls: 0, runs_conceded: 0, wickets: 0 });
    }
    const bowl = bowlerMap.get(bowlerName);
    if (b.is_legal) bowl.legal_balls += 1;
    bowl.runs_conceded += (Number(b.runs) || 0) + (Number(b.extras) || 0);
    if (b.is_wicket) bowl.wickets += 1;
  }

  const batters = [...batterMap.values()].sort((a, b) => b.runs - a.runs);
  const bowlers = [...bowlerMap.values()]
    .map((b) => ({
      name: b.name,
      overs: formatOvers(b.legal_balls),
      runs_conceded: b.runs_conceded,
      wickets: b.wickets,
    }))
    .sort((a, b) => b.wickets - a.wickets || a.runs_conceded - b.runs_conceded);

  const recentBalls = inningsBalls.slice(-12).map((b) => ({
    seq: Number(b.seq),
    over: `${b.over_num}.${b.ball_in_over}`,
    batter: b.batter,
    bowler: b.bowler,
    runs: Number(b.runs),
    extras: Number(b.extras),
    is_legal: Boolean(b.is_legal),
    is_wicket: Boolean(b.is_wicket),
    commentary: b.commentary,
  }));

  return {
    match,
    scorecard,
    totalBallsStored,
    batters,
    bowlers,
    recentBalls,
  };
}

/**
 * Deterministic grounded fallback when Gemini is unavailable, times out, or errors.
 * Only answers facts directly present in PostgreSQL; explicitly refuses unsupported queries.
 */
function buildFallbackAnswer(question, ctx) {
  const q = String(question || '').toLowerCase();
  const sc = ctx.scorecard;

  if (ctx.totalBallsStored === 0) {
    return "No balls have been recorded for this match yet, so I don't have match stats to answer that yet.";
  }

  // Explicitly refuse questions about facts never stored in our database.
  const unsupportedPatterns = [
    /\btoss\b/,
    /\bweather\b/,
    /\brain\b/,
    /\bstadium\b/,
    /\bvenue\b/,
    /\bpitch\b/,
    /\bumpire\b/,
    /\bcrowd\b/,
    /\binjur/,
    /\bwho will win\b/,
    /\bpredict\b/,
    /\bfuture\b/,
    /\bworld cup\b/,
    /\bseries\b/,
    /\bcareer\b/,
  ];
  if (unsupportedPatterns.some((re) => re.test(q))) {
    return "I don't have that information in the stored match data for this game (only ball-by-ball scores, wickets, batters, bowlers, and commentary are recorded).";
  }

  if (/\b(run rate|rr|rate)\b/.test(q)) {
    return `Current run rate is ${sc.run_rate} (${sc.runs}/${sc.wickets} in ${sc.overs} overs).`;
  }

  if (/\b(score|runs|wickets|overs|status|going)\b/.test(q)) {
    return `${ctx.match.title} (innings ${sc.innings}): ${sc.runs}/${sc.wickets} in ${sc.overs} overs (run rate ${sc.run_rate}).`;
  }

  if (/\b(top batter|highest scorer|best batter|most runs|leading scorer|batter)\b/.test(q) && ctx.batters.length > 0) {
    const top = ctx.batters[0];
    return `Top batter in the current innings is ${top.name} with ${top.runs} runs off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes).`;
  }

  if (/\b(top bowler|best bowler|most wickets|leading bowler|bowler)\b/.test(q) && ctx.bowlers.length > 0) {
    const top = ctx.bowlers[0];
    return `Leading bowler in the current innings is ${top.name} with ${top.wickets} wicket(s) for ${top.runs_conceded} runs in ${top.overs} overs.`;
  }

  if (/\b(last ball|latest ball|recent ball|what happened|last delivery)\b/.test(q) && ctx.recentBalls.length > 0) {
    const last = ctx.recentBalls[ctx.recentBalls.length - 1];
    return `Last recorded ball (seq #${last.seq}, over ${last.over}): ${last.commentary}`;
  }

  if (/\b(fours|sixes|boundar)\b/.test(q)) {
    const fours = ctx.batters.reduce((s, b) => s + b.fours, 0);
    const sixes = ctx.batters.reduce((s, b) => s + b.sixes, 0);
    return `In the current innings so far, there have been ${fours} four(s) and ${sixes} six(es).`;
  }

  return (
    `I can only answer using the stored match data for ${ctx.match.title}, and I don't have specific data for that question. ` +
    `Current state: innings ${sc.innings}, ${sc.runs}/${sc.wickets} in ${sc.overs} overs (run rate ${sc.run_rate}).`
  );
}

/**
 * Answers a fan's question strictly grounded in PostgreSQL match/ball/scorecard data.
 * Throws an error with `err.status = 404` if the match does not exist.
 */
async function answerMatchQuestion(matchId, question) {
  const ctx = await loadGroundedMatchContext(matchId);
  if (!ctx) {
    const err = new Error(`Match '${matchId}' not found`);
    err.status = 404;
    throw err;
  }

  const groundedFacts = {
    match: {
      id: ctx.match.id,
      title: ctx.match.title,
      status: ctx.match.status,
    },
    scorecard: ctx.scorecard,
    total_balls_stored: ctx.totalBallsStored,
    current_innings_batters: ctx.batters,
    current_innings_bowlers: ctx.bowlers,
    recent_balls: ctx.recentBalls,
  };

  const prompt = [
    'You are Krikbuzz Live AI, a strictly grounded cricket stats assistant.',
    'Rules:',
    '1. Answer ONLY using the JSON MATCH DATA below.',
    '2. If the requested information is NOT in the JSON MATCH DATA (for example: toss, venue, weather, umpires, injuries, career stats, future predictions, or players not listed), say clearly: "I don\'t have that information in the stored match data." Do NOT guess or invent anything.',
    '3. Keep the answer concise (1 to 3 sentences).',
    '',
    `MATCH DATA: ${JSON.stringify(groundedFacts)}`,
    '',
    `USER QUESTION: ${question}`,
  ].join('\n');

  const geminiAnswer = await callGeminiText(prompt, {
    timeoutMs: ASK_TIMEOUT_MS,
    temperature: 0.1,
    maxOutputTokens: 160,
  });

  if (geminiAnswer) {
    return {
      answer: geminiAnswer,
      source: 'gemini',
      grounded_at_seq: ctx.scorecard.last_seq,
      scorecard: ctx.scorecard,
    };
  }

  return {
    answer: buildFallbackAnswer(question, ctx),
    source: 'fallback',
    grounded_at_seq: ctx.scorecard.last_seq,
    scorecard: ctx.scorecard,
  };
}

module.exports = {
  generateAiBallCommentary,
  enrichBallCommentaryAsync,
  loadGroundedMatchContext,
  buildFallbackAnswer,
  answerMatchQuestion,
};
