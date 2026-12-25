// Centralized API & WebSocket client helpers for Krikbuzz Live.
// Supports optional VITE_API_URL / VITE_WS_URL overrides for deployed environments
// while defaulting cleanly to same-origin (proxied by Vite during local dev).

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

/**
 * Builds the WebSocket URL for a match replay/live stream:
 *   ws(s)://<host>/ws?matchId=<id>&since=<seq>
 */
export function buildWsUrl(matchId, since = 0) {
  const configured = (import.meta.env.VITE_WS_URL || '').replace(/\/$/, '');
  const params = new URLSearchParams({
    matchId: String(matchId),
    since: String(Math.max(0, Number(since) || 0)),
  });

  if (configured) {
    return `${configured}/ws?${params.toString()}`;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?${params.toString()}`;
}

/**
 * Wrapper around fetch() that attaches the Bearer token when present
 * and throws a rich Error with `.status` and `.details` for non-2xx responses.
 */
async function apiFetch(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.details = data?.details;
    throw err;
  }

  return data;
}

// Auth
export const signup = (payload) => apiFetch('/api/auth/signup', { method: 'POST', body: payload });
export const login = (payload) => apiFetch('/api/auth/login', { method: 'POST', body: payload });

// Matches & live balls
export const fetchMatches = () => apiFetch('/api/matches');
export const fetchBalls = (matchId, since = 0) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/balls?since=${encodeURIComponent(since)}`);
export const simulateBall = (matchId, token) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/simulate`, { method: 'POST', token });

// Predictions & leaderboard
export const submitPrediction = (matchId, payload, token) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
    method: 'POST',
    body: payload,
    token,
  });
export const fetchLeaderboard = (matchId) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`);

// Fan chat
export const fetchChatHistory = (matchId, limit = 50) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/chat?limit=${encodeURIComponent(limit)}`);
export const sendChatMessage = (matchId, text, token) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
    method: 'POST',
    body: { text },
    token,
  });

// Grounded AI Q&A
export const askAiQuestion = (matchId, question, token) =>
  apiFetch(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: 'POST',
    body: { question },
    token,
  });
