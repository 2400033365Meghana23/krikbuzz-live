// Sticky live scorecard header showing runs/wickets, legal overs, run rate,
// WebSocket connection state (live / reconnecting / offline), and Admin ball trigger.

export default function ScorecardHeader({
  matches,
  selectedMatchId,
  onSelectMatch,
  scorecard,
  wsStatus,
  reconnectAttempt,
  user,
  onSimulate,
  simulating,
  simulateError,
}) {
  const statusLabel =
    wsStatus === 'live'
      ? 'LIVE'
      : wsStatus === 'reconnecting'
        ? `Reconnecting${reconnectAttempt > 0 ? ` #${reconnectAttempt}` : ''}…`
        : wsStatus === 'connecting'
          ? 'Connecting…'
          : 'Offline';

  const statusClass =
    wsStatus === 'live'
      ? 'conn-live'
      : wsStatus === 'reconnecting' || wsStatus === 'connecting'
        ? 'conn-reconnecting'
        : 'conn-offline';

  return (
    <section className="scorecard" aria-label="Live scorecard">
      <div className="scorecard-top">
        <div className="match-title-row">
          {matches.length > 1 ? (
            <select
              className="match-select"
              value={selectedMatchId}
              onChange={(e) => onSelectMatch(e.target.value)}
              aria-label="Select match"
            >
              {matches.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          ) : (
            <strong style={{ fontSize: '0.96rem' }}>
              {matches[0]?.title || 'Demo T20 Live'}
            </strong>
          )}
          <span className="muted small">Innings {scorecard.innings}</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className={`conn-pill ${statusClass}`} role="status">
            <span className="pulse-dot" aria-hidden="true" />
            {statusLabel}
          </span>

          {user?.role === 'admin' && (
            <button
              type="button"
              className="btn btn-amber btn-sm"
              onClick={onSimulate}
              disabled={simulating}
            >
              {simulating ? 'Bowling…' : '+ Simulate Ball'}
            </button>
          )}
        </div>
      </div>

      {simulateError && (
        <div className="banner banner-error" style={{ marginBottom: 8 }}>
          <span>{simulateError}</span>
        </div>
      )}

      <div className="scorecard-main">
        <div className="tabular">
          <span className="big-score">
            {scorecard.runs}/{scorecard.wickets}
          </span>
          <span className="overs-label">({scorecard.overs} ov)</span>
        </div>

        <div className="score-meta tabular">
          <span>
            CRR <strong>{Number(scorecard.run_rate).toFixed(2)}</strong>
          </span>
          <span>
            Legal <strong>{scorecard.legal_balls}</strong>
          </span>
          <span>
            Seq <strong>#{scorecard.last_seq}</strong>
          </span>
        </div>
      </div>
    </section>
  );
}
