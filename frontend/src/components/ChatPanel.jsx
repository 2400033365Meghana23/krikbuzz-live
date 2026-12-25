// Live fan chat powered by REST persistence (rate limit 5/10s + Gemini moderation)
// and real-time WebSocket `{ type: "chat", ... }` broadcasts.

import { useEffect, useRef, useState } from 'react';
import { sendChatMessage } from '../api.js';

export default function ChatPanel({
  matchId,
  messages,
  loading,
  error: loadError,
  onRetry,
  token,
  user,
  onRequireAuth,
  onMessageSent,
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const endRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    setSendError('');
  }, [matchId]);

  async function handleSend(e) {
    e.preventDefault();
    if (!token) {
      onRequireAuth();
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) return;

    setSendError('');
    setSending(true);

    try {
      const res = await sendChatMessage(matchId, trimmed, token);
      if (res?.message) {
        onMessageSent(res.message);
      }
      setText('');
    } catch (err) {
      // Surface explicit moderation (422) and rate-limit (429) feedback to the user.
      if (err.status === 422) {
        setSendError('Message blocked by moderation. Keep banter respectful!');
      } else if (err.status === 429) {
        setSendError('Slow down — max 5 messages every 10 seconds.');
      } else {
        setSendError(err.message || 'Failed to send message.');
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <div>
      {loadError && (
        <div className="banner banner-error">
          <span>{loadError}</span>
          <button type="button" className="btn btn-sm" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <div style={{ marginBottom: 12 }}>
          <div className="skeleton" style={{ height: 38 }} />
          <div className="skeleton" style={{ height: 38 }} />
          <div className="skeleton" style={{ height: 38 }} />
        </div>
      ) : messages.length === 0 ? (
        <div className="state-box" style={{ padding: '18px 10px' }}>
          Chat is quiet so far. Start the stadium buzz!
        </div>
      ) : (
        <div className="chat-log" role="log" aria-live="polite">
          {messages.map((m) => (
            <div
              key={m.id}
              className={`chat-msg ${user && m.user_id === user.id ? 'self' : ''}`}
            >
              <div className="chat-msg-head">
                <span className="chat-msg-author">{m.user_name}</span>
                <span className="tabular">
                  {m.created_at
                    ? new Date(m.created_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : ''}
                </span>
              </div>
              <div className="chat-msg-text">{m.text}</div>
            </div>
          ))}
          <div ref={endRef} />
        </div>
      )}

      {sendError && <div className="banner banner-error">{sendError}</div>}

      <form className="chat-form" onSubmit={handleSend}>
        <input
          className="input"
          type="text"
          placeholder={user ? 'Say something about the match…' : 'Sign in to join fan chat'}
          maxLength={500}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={sending}
        />
        <button type="submit" className="btn btn-primary" disabled={sending || (user && !text.trim())}>
          {!user ? 'Login' : sending ? '…' : 'Send'}
        </button>
      </form>
      <p className="muted small" style={{ marginTop: 6, marginBottom: 0 }}>
        AI moderated • Rate limit: 5 msgs / 10s
      </p>
    </div>
  );
}
