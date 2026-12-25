// Over run-bucket predictor ('0-5', '6-10', '11+') + ranked fan leaderboard.
// Scoring: 10 pts exact, 3 pts adjacent, 0 pts otherwise.

import { useEffect, useState } from 'react';
import { submitPrediction } from '../api.js';

const BUCKETS = ['0-5', '6-10', '11+'];

export default function PredictionsPanel({
  matchId,
  scorecard,
  token,
  user,
  onRequireAuth,
  leaderboard,
  lbLoading,
  lbError,
  onRefreshLeaderboard,
}) {
  // Default to the next upcoming over (0-indexed to match backend `balls.over_num`).
  const nextOpenOver = Math.floor((Number(scorecard.legal_balls) || 0) / 6) + 1;

  const [innings, setInnings] = useState(scorecard.innings || 1);
  const [over, setOver] = useState(nextOpenOver);
  const [bucket, setBucket] = useState('6-10');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Keep default innings/over synced when switching matches.
  useEffect(() => {
    setInnings(scorecard.innings || 1);
    setOver(Math.floor((Number(scorecard.legal_balls) || 0) / 6) + 1);
    setError('');
    setSuccess('');
  }, [matchId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleSubmit(e) {
    e.preventDefault();
    if (!token) {
      onRequireAuth();
      return;
    }

    setError('');
    setSuccess('');
    setSubmitting(true);

    try {
      await submitPrediction(
        matchId,
        { innings: Number(innings), over: Number(over), bucket },
        token
      );
      setSuccess(`Locked in "${bucket}" for Innings ${innings}, Over ${over}!`);
      onRefreshLeaderboard();
    } catch (err) {
      setError(err.message || 'Could not submit prediction.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div>
      <form onSubmit={handleSubmit} style={{ marginBottom: 18 }}>
        <p className="muted small" style={{ marginTop: 0, marginBottom: 10 }}>
          Predict total runs in an upcoming over. <strong>10 pts</strong> exact,{' '}
          <strong>3 pts</strong> adjacent. Locks once ball 1 is bowled.
        </p>

        {error && <div className="banner banner-error">{error}</div>}
        {success && <div className="banner banner-success">{success}</div>}

        <div className="row-2">
          <div className="field">
            <label htmlFor="pred-innings">Innings</label>
            <input
              id="pred-innings"
              className="input tabular"
              type="number"
              min={1}
              value={innings}
              onChange={(e) => setInnings(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="pred-over">Over # (0-based)</label>
            <input
              id="pred-over"
              className="input tabular"
              type="number"
              min={0}
              value={over}
              onChange={(e) => setOver(e.target.value)}
              required
            />
          </div>
        </div>

        <div className="field">
          <label>Run bucket</label>
          <div className="bucket-grid">
            {BUCKETS.map((b) => (
              <button
                key={b}
                type="button"
                className={`bucket-btn tabular ${bucket === b ? 'selected' : ''}`}
                onClick={() => setBucket(b)}
              >
                {b}
              </button>
            ))}
          </div>
        </div>

        <button type="submit" className="btn btn-primary btn-full" disabled={submitting}>
          {!user ? 'Sign in to Predict' : submitting ? 'Submitting…' : 'Submit Prediction'}
        </button>
      </form>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <h3 className="card-title">Leaderboard</h3>
        <button type="button" className="btn btn-sm" onClick={onRefreshLeaderboard} disabled={lbLoading}>
          Refresh
        </button>
      </div>

      {lbError && <div className="banner banner-error">{lbError}</div>}

      {lbLoading ? (
        <div>
          <div className="skeleton" style={{ height: 32 }} />
          <div className="skeleton" style={{ height: 32 }} />
        </div>
      ) : leaderboard.length === 0 ? (
        <div className="state-box" style={{ padding: '14px 10px' }}>
          No predictions yet. Be the first fan on the board!
        </div>
      ) : (
        <div className="lb-list">
          {leaderboard.map((entry) => (
            <div key={entry.user_id} className="lb-row tabular">
              <span className="lb-rank">#{entry.rank}</span>
              <span className="lb-name">{entry.user_name}</span>
              <span className="muted small">
                {entry.scored_predictions}/{entry.total_predictions} scored
              </span>
              <span className="lb-pts">{entry.total_points} pts</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
