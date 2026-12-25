// Realistic T20 cricket ball simulator.
// - Runs an always-live background loop for match id 'demo' (1 delivery every 3 seconds).
// - Loops endlessly across overs and innings while keeping `seq` strictly monotonic forever.
// - Persists every ball inside a PostgreSQL transaction with row-level locking (FOR UPDATE)
//   so concurrent timer ticks and manual admin triggers can never collide on UNIQUE(match_id, seq).
// - Broadcasts each committed delivery immediately via wsHub.

const pool = require('../db/pool');
const { getMatchScorecard } = require('./scorecard');
const { broadcastBall } = require('./wsHub');
const { scoreCompletedOvers } = require('./predictions');
const { enrichBallCommentaryAsync } = require('./ai');

const DEMO_MATCH_ID = 'demo';
const OVERS_PER_INNINGS = 20;
const MAX_WICKETS = 10;

// Fictional squad rosters for realistic commentary lines.
const TEAM_ONE_BATTERS = [
  'R. Sharma', 'S. Gill', 'V. Kohli', 'S. Yadav', 'K. Rahul',
  'H. Pandya', 'R. Jadeja', 'A. Patel', 'K. Yadav', 'J. Bumrah', 'M. Siraj',
];
const TEAM_TWO_BATTERS = [
  'D. Warner', 'T. Head', 'M. Marsh', 'G. Maxwell', 'M. Stoinis',
  'T. David', 'M. Wade', 'P. Cummins', 'M. Starc', 'A. Zampa', 'J. Hazlewood',
];
const TEAM_ONE_BOWLERS = ['J. Bumrah', 'M. Siraj', 'H. Pandya', 'A. Patel', 'K. Yadav'];
const TEAM_TWO_BOWLERS = ['M. Starc', 'P. Cummins', 'J. Hazlewood', 'A. Zampa', 'G. Maxwell'];

// Per-match promise queue prevents overlapping calls inside this Node process.
const matchLocks = new Map();
let demoTimer = null;

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/**
 * Generates one weighted realistic T20 delivery outcome and commentary line.
 */
function generateDelivery(innings, overNum, ballInOver, wicketCount) {
  const batters = innings === 1 ? TEAM_ONE_BATTERS : TEAM_TWO_BATTERS;
  const bowlers = innings === 1 ? TEAM_TWO_BOWLERS : TEAM_ONE_BOWLERS;

  const batter = batters[Math.min(wicketCount, batters.length - 1)];
  const bowler = bowlers[overNum % bowlers.length];
  const roll = Math.random();

  if (roll < 0.27) {
    return {
      is_legal: true, runs: 0, extras: 0, is_wicket: false, batter, bowler,
      commentary: pickRandom([
        `${bowler} to ${batter}, dot ball. Good length just outside off, defended back.`,
        `${bowler} to ${batter}, no run. Beaten past the outside edge!`,
        `${bowler} to ${batter}, no run. Straight to mid-off, no gap found.`,
      ]),
    };
  }
  if (roll < 0.58) {
    return {
      is_legal: true, runs: 1, extras: 0, is_wicket: false, batter, bowler,
      commentary: pickRandom([
        `${bowler} to ${batter}, 1 run. Tucked away softly to deep square leg.`,
        `${bowler} to ${batter}, 1 run. Driven down to long-off for a quick single.`,
        `${bowler} to ${batter}, 1 run. Worked off the pads to mid-wicket.`,
      ]),
    };
  }
  if (roll < 0.69) {
    return {
      is_legal: true, runs: 2, extras: 0, is_wicket: false, batter, bowler,
      commentary: pickRandom([
        `${bowler} to ${batter}, 2 runs. Nicely placed in the gap past cover, brisk running.`,
        `${bowler} to ${batter}, 2 runs. Pulled into the deep, easy brace.`,
      ]),
    };
  }
  if (roll < 0.72) {
    return {
      is_legal: true, runs: 3, extras: 0, is_wicket: false, batter, bowler,
      commentary: `${bowler} to ${batter}, 3 runs! Great placement through extra cover, stopped just inside the rope.`,
    };
  }
  if (roll < 0.85) {
    return {
      is_legal: true, runs: 4, extras: 0, is_wicket: false, batter, bowler,
      commentary: pickRandom([
        `${bowler} to ${batter}, FOUR! Cracked through the covers, races to the fence.`,
        `${bowler} to ${batter}, FOUR! Short and punished square of the wicket!`,
        `${bowler} to ${batter}, FOUR! Clean loft over mid-off, one bounce and over.`,
      ]),
    };
  }
  if (roll < 0.91) {
    return {
      is_legal: true, runs: 6, extras: 0, is_wicket: false, batter, bowler,
      commentary: pickRandom([
        `${bowler} to ${batter}, SIX! Launched high over long-on into the crowd!`,
        `${bowler} to ${batter}, SIX! Huge strike off the front foot, clears deep mid-wicket!`,
      ]),
    };
  }
  if (roll < 0.95) {
    return {
      is_legal: true, runs: 0, extras: 0, is_wicket: true, batter, bowler,
      commentary: pickRandom([
        `OUT! ${bowler} to ${batter}, WICKET! Edges behind to the keeper.`,
        `OUT! ${bowler} to ${batter}, WICKET! Clean bowled, off stump knocked back!`,
        `OUT! ${bowler} to ${batter}, WICKET! Slogs it high and caught at deep mid-wicket.`,
      ]),
    };
  }
  if (roll < 0.98) {
    return {
      is_legal: false, runs: 0, extras: 1, is_wicket: false, batter, bowler,
      commentary: `${bowler} to ${batter}, WIDE ball. Drifts down the leg side, extra run added.`,
    };
  }
  return {
    is_legal: false, runs: Math.random() < 0.5 ? 1 : 0, extras: 1, is_wicket: false, batter, bowler,
    commentary: `${bowler} to ${batter}, NO BALL! Overstepped the popping crease, free hit coming up.`,
  };
}

/**
 * Serializes execution per matchId so rapid triggers run sequentially without race conditions.
 */
function withMatchLock(matchId, fn) {
  const prev = matchLocks.get(matchId) || Promise.resolve();
  const next = prev.then(fn, fn);
  matchLocks.set(matchId, next.catch(() => {}));
  return next;
}

/**
 * Generates, stores, and broadcasts the very next delivery for `matchId`.
 * Safe to call from both the background demo loop and POST /api/matches/:id/simulate.
 */
async function simulateNextBall(matchId) {
  return withMatchLock(matchId, async () => {
    const client = await pool.connect();
    let insertedBall;

    try {
      await client.query('BEGIN');

      // Lock the match row for the duration of the transaction to serialize multi-process writes.
      const matchRes = await client.query(
        `SELECT id, current_innings, current_over, status
         FROM matches
         WHERE id = $1
         FOR UPDATE`,
        [matchId]
      );

      if (matchRes.rows.length === 0) {
        const err = new Error(`Match '${matchId}' not found`);
        err.status = 404;
        throw err;
      }

      const match = matchRes.rows[0];

      // Determine the highest existing seq for this match (0 if no balls exist yet).
      const seqRes = await client.query(
        `SELECT COALESCE(MAX(seq), 0)::int AS last_seq
         FROM balls
         WHERE match_id = $1`,
        [matchId]
      );
      const nextSeq = seqRes.rows[0].last_seq + 1;

      // Read current innings state strictly from stored balls in PostgreSQL.
      const scorecard = await getMatchScorecard(matchId, match.current_innings || 1, client);
      let innings = scorecard.last_seq === 0 ? (match.current_innings || 1) : scorecard.innings;
      let legalBalls = scorecard.last_seq === 0 ? 0 : scorecard.legal_balls;
      let wickets = scorecard.last_seq === 0 ? 0 : scorecard.wickets;

      // Roll over to the next innings (or loop innings 2 -> 1) when overs or wickets end.
      if (legalBalls >= OVERS_PER_INNINGS * 6 || wickets >= MAX_WICKETS) {
        innings = innings === 1 ? 2 : 1;
        legalBalls = 0;
        wickets = 0;
      }

      const overNum = Math.floor(legalBalls / 6);
      const ballInOver = (legalBalls % 6) + 1;

      const delivery = generateDelivery(innings, overNum, ballInOver, wickets);

      const insertRes = await client.query(
        `INSERT INTO balls (
           match_id, seq, innings, over_num, ball_in_over, is_legal,
           runs, extras, is_wicket, batter, bowler, commentary
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, match_id, seq, innings, over_num, ball_in_over, is_legal,
                   runs, extras, is_wicket, batter, bowler, commentary, created_at`,
        [
          matchId,
          nextSeq,
          innings,
          overNum,
          ballInOver,
          delivery.is_legal,
          delivery.runs,
          delivery.extras,
          delivery.is_wicket,
          delivery.batter,
          delivery.bowler,
          delivery.commentary,
        ]
      );
      insertedBall = insertRes.rows[0];

      // Keep the matches table metadata in sync with the newly committed ball.
      const updatedLegalBalls = legalBalls + (delivery.is_legal ? 1 : 0);
      const updatedOver = Math.floor(updatedLegalBalls / 6);

      await client.query(
        `UPDATE matches
         SET status = 'live', current_innings = $2, current_over = $3
         WHERE id = $1`,
        [matchId, innings, updatedOver]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Broadcast AFTER commit so reconnecting clients querying Postgres can always see this seq.
    broadcastBall(matchId, insertedBall);

    // Trigger non-blocking AI commentary enrichment AFTER broadcasting the ball so neither
    // the simulator loop nor WebSocket delivery ever waits on Gemini latency.
    getMatchScorecard(matchId, insertedBall.innings)
      .then((latestScorecard) => enrichBallCommentaryAsync(matchId, insertedBall, latestScorecard))
      .catch(() => {});

    // Automatically score predictions whenever a delivery finishes an over (or ends the innings).
    try {
      await scoreCompletedOvers(matchId);
    } catch (scoreErr) {
      console.error(`Failed to score completed overs for '${matchId}':`, scoreErr.message);
    }

    return insertedBall;
  });
}

/**
 * Starts the always-live background simulator for match id 'demo'.
 * Emits 1 realistic delivery every 3 seconds by default and never stops on transient errors.
 */
function startDemoSimulator(intervalMs = 3000) {
  if (demoTimer) {
    return;
  }

  console.log(`Starting live simulator for match '${DEMO_MATCH_ID}' (every ${intervalMs}ms).`);

  demoTimer = setInterval(async () => {
    try {
      await simulateNextBall(DEMO_MATCH_ID);
    } catch (err) {
      console.error(`Demo simulator tick failed for '${DEMO_MATCH_ID}':`, err.message);
    }
  }, intervalMs);

  // Do not hold the Node event loop open solely for this timer during graceful shutdown.
  if (typeof demoTimer.unref === 'function') {
    demoTimer.unref();
  }
}

/**
 * Stops the background demo simulator timer (useful during graceful shutdown or tests).
 */
function stopDemoSimulator() {
  if (demoTimer) {
    clearInterval(demoTimer);
    demoTimer = null;
  }
}

module.exports = {
  DEMO_MATCH_ID,
  simulateNextBall,
  startDemoSimulator,
  stopDemoSimulator,
};
