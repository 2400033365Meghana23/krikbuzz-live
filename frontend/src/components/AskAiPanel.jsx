// Grounded AI Q&A panel calling POST /api/matches/:id/ask.
// Answers are grounded strictly in PostgreSQL match/ball/scorecard data.

import { useState } from 'react';
import { askAiQuestion } from '../api.js';

const SUGGESTED = [
  'What is the current score and run rate?',
  'Who is the top batter right now?',
  'Who is the leading bowler?',
  'Did they win the toss?',
];

export default function AskAiPanel({ matchId, token, user, onRequireAuth }) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  async function submitQuestion(qText) {
    if (!token) {
      onRequireAuth();
      return;
    }

    const trimmed = qText.trim();
    if (!trimmed) return;

    setQuestion(trimmed);
    setError('');
    setLoading(true);

    try {
      const data = await askAiQuestion(matchId, trimmed, token);
      setResult(data);
    } catch (err) {
      setError(err.message || 'Could not reach Grounded AI.');
    } finally {
      setLoading(false);
    }
  }

  function handleFormSubmit(e) {
    e.preventDefault();
    submitQuestion(question);
  }

  return (
    <div>
      <p className="muted small" style={{ marginTop: 0, marginBottom: 10 }}>
        Ask anything about this match. Answers are grounded strictly in stored ball data — if a
        fact isn&apos;t recorded, the AI will say so.
      </p>

      <div className="chip-row">
        {SUGGESTED.map((s) => (
          <button
            key={s}
            type="button"
            className="chip"
            onClick={() => submitQuestion(s)}
            disabled={loading}
          >
            {s}
          </button>
        ))}
      </div>

      <form className="chat-form" onSubmit={handleFormSubmit}>
        <input
          className="input"
          type="text"
          placeholder={user ? 'Ask a question about the match…' : 'Sign in to ask Krikbuzz AI'}
          maxLength={300}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={loading}
        />
        <button type="submit" className="btn btn-primary" disabled={loading || (user && !question.trim())}>
          {!user ? 'Login' : loading ? '…' : 'Ask'}
        </button>
      </form>

      {error && (
        <div className="banner banner-error" style={{ marginTop: 10, marginBottom: 0 }}>
          {error}
        </div>
      )}

      {loading && (
        <div className="ai-answer-box">
          <div className="skeleton" style={{ width: '90%' }} />
          <div className="skeleton" style={{ width: '65%', marginBottom: 0 }} />
        </div>
      )}

      {!loading && result && (
        <div className="ai-answer-box">
          <div>{result.answer}</div>
          <div className="ai-answer-meta tabular">
            <span className="ai-tag">{result.source === 'gemini' ? 'GEMINI' : 'GROUNDED'}</span>
            <span>Grounded at seq #{result.grounded_at_seq}</span>
          </div>
        </div>
      )}

      {!loading && !result && !error && (
        <div className="state-box" style={{ padding: '16px 8px 4px' }}>
          Tap a suggested question or type your own above.
        </div>
      )}
    </div>
  );
}
