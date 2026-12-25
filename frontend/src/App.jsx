// Main Krikbuzz Live Match Centre application.
//
// Key real-time design walkthrough:
//   1. Hydrates match list, initial balls (since=0), chat history, and leaderboard over REST.
//   2. Opens a native WebSocket to `/ws?matchId=<id>&since=<lastSeqRef.current>`.
//   3. On every incoming `{ type: "ball" }` frame:
//        - Deduplicates by `seq` so reconnect overlaps never create duplicate rows.
//        - Advances `lastSeqRef.current` so any future reconnect resumes cleanly with zero gaps.
//   4. Handles `{ type: "commentary" }` frames by upgrading the matching ball's text in place.
//   5. Handles `{ type: "chat" }` frames by appending (deduplicated by `id`).
//   6. On disconnect, retries with exponential backoff (1s -> 2s -> 4s -> 5s max).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildWsUrl,
  fetchBalls,
  fetchChatHistory,
  fetchLeaderboard,
  fetchMatches,
  simulateBall,
} from './api.js';
import AuthPanel from './components/AuthPanel.jsx';
import ScorecardHeader from './components/ScorecardHeader.jsx';
import BallFeed from './components/BallFeed.jsx';
import PredictionsPanel from './components/PredictionsPanel.jsx';
import ChatPanel from './components/ChatPanel.jsx';
import AskAiPanel from './components/AskAiPanel.jsx';

const TOKEN_STORAGE_KEY = 'krikbuzz_token';
const USER_STORAGE_KEY = 'krikbuzz_user';

function readStoredUser() {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Derives the live scorecard strictly from the current contiguous innings slice of `balls`
 * (mirrors backend src/services/scorecard.js so the header updates instantly on every WS frame).
 */
function computeLiveScorecard(balls, fallbackInnings = 1) {
  if (!balls || balls.length === 0) {
    return {
      innings: fallbackInnings,
      runs: 0,
      wickets: 0,
      legal_balls: 0,
      overs: '0.0',
      run_rate: 0,
      last_seq: 0,
    };
  }

  const lastInnings = Number(balls[balls.length - 1].innings);
  let start = balls.length - 1;
  while (start > 0 && Number(balls[start - 1].innings) === lastInnings) {
    start -= 1;
  }

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  for (let i = start; i < balls.length; i += 1) {
    const b = balls[i];
    runs += (Number(b.runs) || 0) + (Number(b.extras) || 0);
    if (b.is_wicket) wickets += 1;
    if (b.is_legal) legalBalls += 1;
  }

  const overs = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
  const runRate = legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0;

  return {
    innings: lastInnings,
    runs,
    wickets,
    legal_balls: legalBalls,
    overs,
    run_rate: runRate,
    last_seq: Number(balls[balls.length - 1].seq) || 0,
  };
}

export default function App() {
  // Auth state backed by localStorage
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_STORAGE_KEY) || '');
  const [user, setUser] = useState(readStoredUser);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  // Navigation tabs (mobile shows all 4; desktop shows side panel tabs)
  const [mobileTab, setMobileTab] = useState('feed');
  const [sideTab, setSideTab] = useState('predict');

  // Matches & selection
  const [matches, setMatches] = useState([]);
  const [selectedMatchId, setSelectedMatchId] = useState('demo');
  const [matchesError, setMatchesError] = useState('');

  // Balls & WebSocket state
  const [balls, setBalls] = useState([]);
  const [ballsLoading, setBallsLoading] = useState(true);
  const [ballsError, setBallsError] = useState('');
  const [wsStatus, setWsStatus] = useState('connecting');
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  // Admin simulate button state
  const [simulating, setSimulating] = useState(false);
  const [simulateError, setSimulateError] = useState('');

  // Leaderboard state
  const [leaderboard, setLeaderboard] = useState([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [lbError, setLbError] = useState('');

  // Chat state
  const [chatMessages, setChatMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [chatError, setChatError] = useState('');

  // Tracks highest ball `seq` already seen for `since=<lastSeq>` reconnect replay.
  const lastSeqRef = useRef(0);
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const attemptRef = useRef(0);

  const selectedMatch = useMemo(
    () => matches.find((m) => m.id === selectedMatchId) || null,
    [matches, selectedMatchId]
  );

  const scorecard = useMemo(
    () => computeLiveScorecard(balls, selectedMatch?.scorecard?.innings || 1),
    [balls, selectedMatch]
  );

  const handleAuthenticated = useCallback((newToken, newUser) => {
    setToken(newToken);
    setUser(newUser);
    localStorage.setItem(TOKEN_STORAGE_KEY, newToken);
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(newUser));
  }, []);

  const handleLogout = useCallback(() => {
    setToken('');
    setUser(null);
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(USER_STORAGE_KEY);
  }, []);

  const appendBallDedup = useCallback((incoming) => {
    const seq = Number(incoming.seq);
    if (!Number.isInteger(seq)) return;

    if (seq > lastSeqRef.current) {
      lastSeqRef.current = seq;
    }

    setBalls((prev) => {
      if (prev.some((b) => Number(b.seq) === seq)) {
        return prev;
      }
      const next = [...prev, incoming];
      next.sort((a, b) => Number(a.seq) - Number(b.seq));
      return next;
    });
  }, []);

  const appendChatDedup = useCallback((incoming) => {
    setChatMessages((prev) => {
      if (prev.some((m) => Number(m.id) === Number(incoming.id))) {
        return prev;
      }
      return [...prev, incoming];
    });
  }, []);

  const loadMatches = useCallback(async () => {
    try {
      setMatchesError('');
      const data = await fetchMatches();
      const list = data.matches || [];
      setMatches(list);
      if (list.length > 0 && !list.some((m) => m.id === selectedMatchId)) {
        setSelectedMatchId(list[0].id);
      }
    } catch (err) {
      setMatchesError(err.message || 'Could not load matches from backend.');
    }
  }, [selectedMatchId]);

  const loadBalls = useCallback(async (matchId) => {
    setBallsLoading(true);
    setBallsError('');
    try {
      const data = await fetchBalls(matchId, 0);
      const list = data.balls || [];
      setBalls(list);
      lastSeqRef.current = list.length > 0 ? Number(list[list.length - 1].seq) : 0;
    } catch (err) {
      setBallsError(err.message || 'Failed to load ball-by-ball feed.');
    } finally {
      setBallsLoading(false);
    }
  }, []);

  const loadLeaderboard = useCallback(async (matchId) => {
    setLbLoading(true);
    setLbError('');
    try {
      const data = await fetchLeaderboard(matchId);
      setLeaderboard(data.leaderboard || []);
    } catch (err) {
      setLbError(err.message || 'Failed to load leaderboard.');
    } finally {
      setLbLoading(false);
    }
  }, []);

  const loadChat = useCallback(async (matchId) => {
    setChatLoading(true);
    setChatError('');
    try {
      const data = await fetchChatHistory(matchId, 50);
      setChatMessages(data.messages || []);
    } catch (err) {
      setChatError(err.message || 'Failed to load chat history.');
    } finally {
      setChatLoading(false);
    }
  }, []);

  // Initial match list load
  useEffect(() => {
    loadMatches();
  }, [loadMatches]);

  // Hydrate match data + manage WebSocket lifecycle with `since=<lastSeq>` reconnect replay
  useEffect(() => {
    if (!selectedMatchId) return undefined;

    let cancelled = false;
    lastSeqRef.current = 0;
    attemptRef.current = 0;
    setBalls([]);
    setChatMessages([]);
    setLeaderboard([]);
    setReconnectAttempt(0);
    setSimulateError('');

    function connectWs() {
      if (cancelled) return;

      const since = lastSeqRef.current;
      const isRetry = attemptRef.current > 0;
      setWsStatus(isRetry ? 'reconnecting' : 'connecting');

      const ws = new WebSocket(buildWsUrl(selectedMatchId, since));
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        attemptRef.current = 0;
        setReconnectAttempt(0);
        setWsStatus('live');
      };

      ws.onmessage = (event) => {
        if (cancelled) return;
        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }

        if (frame.type === 'ball') {
          appendBallDedup(frame);
        } else if (frame.type === 'commentary') {
          setBalls((prev) =>
            prev.map((b) =>
              Number(b.seq) === Number(frame.seq)
                ? { ...b, commentary: frame.commentary, ai_enhanced: true }
                : b
            )
          );
        } else if (frame.type === 'chat') {
          appendChatDedup(frame);
        }
      };

      ws.onerror = () => {
        // Close event handles reconnect scheduling.
      };

      ws.onclose = () => {
        if (cancelled) return;
        attemptRef.current += 1;
        setReconnectAttempt(attemptRef.current);
        setWsStatus('reconnecting');

        const delayMs = Math.min(5000, 1000 * 2 ** (attemptRef.current - 1));
        reconnectTimerRef.current = setTimeout(connectWs, delayMs);
      };
    }

    // Load initial REST snapshot first, then attach WS at since=<lastSeq>
    Promise.all([
      loadBalls(selectedMatchId),
      loadLeaderboard(selectedMatchId),
      loadChat(selectedMatchId),
    ]).finally(() => {
      if (!cancelled) {
        connectWs();
      }
    });

    return () => {
      cancelled = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [
    selectedMatchId,
    loadBalls,
    loadLeaderboard,
    loadChat,
    appendBallDedup,
    appendChatDedup,
  ]);

  // Refresh leaderboard quietly when an over finishes (every 6th legal ball).
  useEffect(() => {
    if (scorecard.legal_balls > 0 && scorecard.legal_balls % 6 === 0) {
      loadLeaderboard(selectedMatchId);
    }
  }, [scorecard.legal_balls, selectedMatchId, loadLeaderboard]);

  async function handleSimulate() {
    if (!token) {
      setAuthModalOpen(true);
      return;
    }
    setSimulating(true);
    setSimulateError('');
    try {
      const res = await simulateBall(selectedMatchId, token);
      if (res?.ball) {
        appendBallDedup(res.ball);
      }
    } catch (err) {
      setSimulateError(err.message || 'Failed to simulate delivery.');
    } finally {
      setSimulating(false);
    }
  }

  // Keep desktop right-panel tab in sync when user clicks a mobile tab other than 'feed'.
  function handleMobileTabClick(tab) {
    setMobileTab(tab);
    if (tab !== 'feed') {
      setSideTab(tab);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            K
          </div>
          <div>
            <div className="brand-title">Krikbuzz Live</div>
            <div className="brand-sub">Real-time Match Centre + Grounded AI</div>
          </div>
        </div>

        <div className="auth-bar">
          {user ? (
            <>
              <span className="user-pill" title={user.email}>
                <span>{user.name}</span>
                <span className={`role-badge ${user.role === 'admin' ? 'admin' : ''}`}>
                  {user.role}
                </span>
              </span>
              <button type="button" className="btn btn-sm" onClick={handleLogout}>
                Logout
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAuthModalOpen(true)}>
              Sign In
            </button>
          )}
        </div>
      </header>

      {matchesError && (
        <div className="banner banner-error">
          <span>{matchesError}</span>
          <button type="button" className="btn btn-sm" onClick={loadMatches}>
            Retry
          </button>
        </div>
      )}

      <ScorecardHeader
        matches={matches}
        selectedMatchId={selectedMatchId}
        onSelectMatch={setSelectedMatchId}
        scorecard={scorecard}
        wsStatus={wsStatus}
        reconnectAttempt={reconnectAttempt}
        user={user}
        onSimulate={handleSimulate}
        simulating={simulating}
        simulateError={simulateError}
      />

      <nav className="mobile-tabs" aria-label="Match sections">
        {[
          { id: 'feed', label: 'Feed' },
          { id: 'predict', label: 'Predict' },
          { id: 'chat', label: 'Chat' },
          { id: 'ask', label: 'Ask AI' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            className={`tab-btn ${mobileTab === t.id ? 'active' : ''}`}
            onClick={() => handleMobileTabClick(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <main className="match-grid">
        <div className={mobileTab !== 'feed' ? 'hidden-mobile' : ''}>
          <BallFeed
            balls={balls}
            loading={ballsLoading}
            error={ballsError}
            wsStatus={wsStatus}
            onRetry={() => loadBalls(selectedMatchId)}
          />
        </div>

        <section className={`card ${mobileTab === 'feed' ? 'hidden-mobile' : ''}`}>
          <div className="desktop-side-tabs" role="tablist" aria-label="Interactive panels">
            {[
              { id: 'predict', label: 'Predict' },
              { id: 'chat', label: 'Chat' },
              { id: 'ask', label: 'Ask AI' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={sideTab === t.id}
                className={`tab-btn ${sideTab === t.id ? 'active' : ''}`}
                onClick={() => setSideTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="card-body">
            {sideTab === 'predict' && (
              <PredictionsPanel
                matchId={selectedMatchId}
                scorecard={scorecard}
                token={token}
                user={user}
                onRequireAuth={() => setAuthModalOpen(true)}
                leaderboard={leaderboard}
                lbLoading={lbLoading}
                lbError={lbError}
                onRefreshLeaderboard={() => loadLeaderboard(selectedMatchId)}
              />
            )}

            {sideTab === 'chat' && (
              <ChatPanel
                matchId={selectedMatchId}
                messages={chatMessages}
                loading={chatLoading}
                error={chatError}
                onRetry={() => loadChat(selectedMatchId)}
                token={token}
                user={user}
                onRequireAuth={() => setAuthModalOpen(true)}
                onMessageSent={appendChatDedup}
              />
            )}

            {sideTab === 'ask' && (
              <AskAiPanel
                matchId={selectedMatchId}
                token={token}
                user={user}
                onRequireAuth={() => setAuthModalOpen(true)}
              />
            )}
          </div>
        </section>
      </main>

      <AuthPanel
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={handleAuthenticated}
      />
    </div>
  );
}
