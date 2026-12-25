// Native WebSocket hub (`ws`) mounted at /ws?matchId=<id>&since=<seq>.
//
// HOW RECONNECT REPLAY PREVENTS BOTH GAPS AND DUPLICATES:
//   Naive implementations query missed balls from Postgres FIRST and subscribe to live
//   broadcasts AFTER. Any ball broadcast during that async DB query is silently LOST (gap).
//   Conversely, subscribing first without tracking sequence numbers sends in-flight balls
//   twice—once from the DB replay and once from the live broadcast (duplicate).
//
//   This hub eliminates both bugs with a 3-step handshake per client:
//     1. Register the client IMMEDIATELY in `matchClients` with:
//          - replaying: true
//          - lastSentSeq: parsed `since` (default 0)
//          - buffer: []
//        Any live ball broadcast while the DB query runs is captured in `client.buffer`.
//     2. Query Postgres for `match_id = $1 AND seq > $2 ORDER BY seq ASC` and send every
//        missed ball in ascending order, advancing `client.lastSentSeq` on each send.
//     3. Drain `client.buffer` sorted by `seq ASC`, skipping any frame where
//        `frame.seq <= client.lastSentSeq` (deduplicating overlap with the DB snapshot),
//        then set `client.replaying = false`.
//   Afterwards, live broadcasts simply check `frame.seq > client.lastSentSeq` before sending.

const { WebSocketServer, WebSocket } = require('ws');
const pool = require('../db/pool');

// Map<matchId, Set<clientState>>
const matchClients = new Map();

/**
 * Converts a PostgreSQL `balls` row into the canonical WebSocket JSON frame.
 * Every ball frame carries `type: "ball"` and a strictly increasing integer `seq`.
 */
function formatBallFrame(ball) {
  return {
    type: 'ball',
    matchId: ball.match_id,
    seq: Number(ball.seq),
    innings: Number(ball.innings),
    over_num: Number(ball.over_num),
    ball_in_over: Number(ball.ball_in_over),
    is_legal: Boolean(ball.is_legal),
    runs: Number(ball.runs),
    extras: Number(ball.extras),
    is_wicket: Boolean(ball.is_wicket),
    batter: ball.batter,
    bowler: ball.bowler,
    commentary: ball.commentary,
    created_at: ball.created_at,
  };
}

/**
 * Sends a single ball frame to one client ONLY if its `seq` is strictly greater
 * than `client.lastSentSeq`, guaranteeing no duplicates and monotonic delivery.
 */
function sendFrameIfNew(client, frame) {
  if (client.ws.readyState !== WebSocket.OPEN) {
    return;
  }
  if (frame.seq <= client.lastSentSeq) {
    return;
  }
  client.ws.send(JSON.stringify(frame));
  client.lastSentSeq = frame.seq;
}

/**
 * Adds a client state entry to the room for its matchId.
 */
function addClient(client) {
  let set = matchClients.get(client.matchId);
  if (!set) {
    set = new Set();
    matchClients.set(client.matchId, set);
  }
  set.add(client);
}

/**
 * Removes a client state entry and cleans up empty match rooms.
 */
function removeClient(client) {
  const set = matchClients.get(client.matchId);
  if (!set) {
    return;
  }
  set.delete(client);
  if (set.size === 0) {
    matchClients.delete(client.matchId);
  }
}

/**
 * Broadcasts a newly persisted ball immediately to every subscriber of `matchId`.
 * Clients still running their DB replay buffer the frame for gap-free merging.
 */
function broadcastBall(matchId, ballRow) {
  const set = matchClients.get(matchId);
  if (!set || set.size === 0) {
    return;
  }

  const frame = formatBallFrame(ballRow);

  for (const client of set) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      continue;
    }

    if (client.replaying) {
      // Hold live events until the DB replay finishes so we can merge by `seq`.
      client.buffer.push(frame);
    } else {
      sendFrameIfNew(client, frame);
    }
  }
}

/**
 * Converts a PostgreSQL `chat_messages` row into the canonical WebSocket chat frame.
 */
function formatChatFrame(chatRow) {
  return {
    type: 'chat',
    id: Number(chatRow.id),
    matchId: chatRow.match_id,
    user_id: chatRow.user_id,
    user_name: chatRow.user_name,
    text: chatRow.text,
    created_at: chatRow.created_at,
  };
}

/**
 * Broadcasts a newly persisted chat message immediately to every subscriber of `matchId`.
 * Chat frames bypass `client.lastSentSeq` because sequence tracking applies strictly to balls.
 */
function broadcastChat(matchId, chatRow) {
  const set = matchClients.get(matchId);
  if (!set || set.size === 0) {
    return;
  }

  const payload = JSON.stringify(formatChatFrame(chatRow));

  for (const client of set) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      continue;
    }
    client.ws.send(payload);
  }
}

/**
 * Broadcasts an asynchronous AI commentary upgrade for an already-sent ball.
 * Sent as `type: "commentary"` so clients update that ball's text in place
 * without duplicating the delivery or disturbing `client.lastSentSeq`.
 */
function broadcastCommentary(matchId, { seq, commentary, source = 'gemini' }) {
  const set = matchClients.get(matchId);
  if (!set || set.size === 0) {
    return;
  }

  const payload = JSON.stringify({
    type: 'commentary',
    matchId,
    seq: Number(seq),
    commentary,
    source,
  });

  for (const client of set) {
    if (client.ws.readyState !== WebSocket.OPEN) {
      continue;
    }
    client.ws.send(payload);
  }
}

/**
 * Attaches the native WebSocket server to the existing Node http.Server at `/ws`.
 * Clients connect with: ws://<host>/ws?matchId=<id>&since=<seq>
 */
function attachWsHub(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', async (ws, req) => {
    // Parse query string parameters from the upgrade request URL.
    const url = new URL(req.url || '/ws', 'http://localhost');
    const matchId = (url.searchParams.get('matchId') || '').trim();
    const rawSince = url.searchParams.get('since');
    const since = rawSince === null || rawSince === '' ? 0 : Number(rawSince);

    if (!matchId) {
      ws.close(1008, 'Query parameter matchId is required');
      return;
    }
    if (!Number.isInteger(since) || since < 0) {
      ws.close(1008, 'Query parameter since must be a non-negative integer');
      return;
    }

    const client = {
      ws,
      matchId,
      replaying: true,
      lastSentSeq: since,
      buffer: [],
      closed: false,
    };

    // Step 1: Subscribe BEFORE querying Postgres so no live ball can slip through the cracks.
    addClient(client);

    ws.on('close', () => {
      client.closed = true;
      removeClient(client);
    });

    ws.on('error', (err) => {
      console.error(`WebSocket error for match ${matchId}:`, err.message);
      client.closed = true;
      removeClient(client);
    });

    try {
      // Step 2: Fetch and replay all missed balls strictly after `since` in ascending seq order.
      const result = await pool.query(
        `SELECT id, match_id, seq, innings, over_num, ball_in_over, is_legal,
                runs, extras, is_wicket, batter, bowler, commentary, created_at
         FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, since]
      );

      if (client.closed || ws.readyState !== WebSocket.OPEN) {
        return;
      }

      for (const row of result.rows) {
        sendFrameIfNew(client, formatBallFrame(row));
      }

      // Step 3: Merge any live frames that arrived while the DB query was in flight.
      // Sorting + checking `frame.seq > client.lastSentSeq` eliminates both gaps and duplicates.
      client.buffer.sort((a, b) => a.seq - b.seq);
      while (client.buffer.length > 0) {
        const frame = client.buffer.shift();
        sendFrameIfNew(client, frame);
      }

      // Transition seamlessly to live push delivery (single-threaded JS prevents any race here).
      client.replaying = false;
    } catch (err) {
      console.error(`Failed to replay balls for match ${matchId}:`, err);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1011, 'Failed to load match replay');
      }
      removeClient(client);
    }
  });

  console.log('WebSocket hub attached at /ws?matchId=<id>&since=<seq>');
  return wss;
}

module.exports = {
  attachWsHub,
  broadcastBall,
  broadcastChat,
  broadcastCommentary,
  formatBallFrame,
  formatChatFrame,
};
