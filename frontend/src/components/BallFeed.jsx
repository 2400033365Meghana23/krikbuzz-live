// Real-time ball-by-ball commentary feed with outcome pills,
// AI-enhanced badge (for async Gemini upgrades), and explicit UI states.

function getOutcomeBadge(ball) {
  if (ball.is_wicket) return { label: 'W', className: 'outcome-wicket' };
  if (!ball.is_legal) return { label: ball.extras > 0 ? `+${ball.extras}` : 'EX', className: 'outcome-extra' };
  if (ball.runs === 6) return { label: '6', className: 'outcome-six' };
  if (ball.runs === 4) return { label: '4', className: 'outcome-four' };
  return { label: String(ball.runs), className: '' };
}

export default function BallFeed({ balls, loading, error, wsStatus, onRetry }) {
  // Show newest delivery first for mobile live-tracking ergonomics.
  const ordered = [...balls].reverse();

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Ball-by-Ball Commentary</h2>
        <span className="muted small tabular">{balls.length} balls</span>
      </div>

      {wsStatus === 'reconnecting' && (
        <div style={{ padding: '10px 14px 0' }}>
          <div className="banner banner-warn" style={{ marginBottom: 0 }}>
            <span>Connection dropped — replaying missed balls using since=&lt;lastSeq&gt;…</span>
          </div>
        </div>
      )}

      {error && (
        <div style={{ padding: '10px 14px 0' }}>
          <div className="banner banner-error" style={{ marginBottom: 0 }}>
            <span>{error}</span>
            <button type="button" className="btn btn-sm" onClick={onRetry}>
              Retry
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="card-body" aria-label="Loading ball feed">
          <div className="skeleton" style={{ width: '40%' }} />
          <div className="skeleton" style={{ width: '92%' }} />
          <div className="skeleton" style={{ width: '35%', marginTop: 16 }} />
          <div className="skeleton" style={{ width: '84%' }} />
          <div className="skeleton" style={{ width: '38%', marginTop: 16 }} />
          <div className="skeleton" style={{ width: '88%' }} />
        </div>
      ) : ordered.length === 0 ? (
        <div className="state-box">
          No deliveries recorded yet. As soon as the next ball is bowled, it will appear live here.
        </div>
      ) : (
        <div className="feed-list">
          {ordered.map((ball) => {
            const badge = getOutcomeBadge(ball);
            return (
              <article key={ball.seq} className="ball-row">
                <div className="ball-badge-col tabular">
                  <div className={`outcome-badge ${badge.className}`}>{badge.label}</div>
                  <span className="ball-over">
                    {ball.over_num}.{ball.ball_in_over}
                  </span>
                </div>

                <div className="ball-content">
                  <div className="ball-meta tabular">
                    <span>Inn {ball.innings}</span>
                    <span>•</span>
                    <span>
                      {ball.bowler} to {ball.batter}
                    </span>
                    <span>•</span>
                    <span>#{ball.seq}</span>
                    {ball.ai_enhanced && <span className="ai-tag">AI</span>}
                  </div>
                  <div className="ball-text">{ball.commentary}</div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
