import { useEffect, useState, type FormEvent } from 'react';
import type { IncidentSeverity } from '@cockpit/protocol';
import { socketClient, type SocketStatus } from '../socket/socket-client';
import { useIncidentStore } from '../store/incident.store';
import { getTelemetryFreshness, useTelemetryStore } from '../store/telemetry.store';
import { candidateDispatchTestId, candidateRowTestId, incidentRowTestId, TESTIDS } from '../testids';

function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function IncidentPanel() {
  const incidents = useIncidentStore((s) => s.incidents);
  const selectedId = useIncidentStore((s) => s.selectedIncidentId);
  const candidatesByIncident = useIncidentStore((s) => s.candidatesByIncident);
  const candidatesLoading = useIncidentStore((s) => s.candidatesLoading);
  const candidatesError = useIncidentStore((s) => s.candidatesError);
  const placingOnMap = useIncidentStore((s) => s.placingOnMap);
  const draftCoords = useIncidentStore((s) => s.draftCoords);
  const busyAction = useIncidentStore((s) => s.busyAction);
  const feedback = useIncidentStore((s) => s.feedback);

  const selectIncident = useIncidentStore((s) => s.selectIncident);
  const setPlacingOnMap = useIncidentStore((s) => s.setPlacingOnMap);
  const loadCandidates = useIncidentStore((s) => s.loadCandidates);
  const createIncident = useIncidentStore((s) => s.createIncident);
  const dispatchIncident = useIncidentStore((s) => s.dispatchIncident);
  const updateIncident = useIncidentStore((s) => s.updateIncident);
  const sendCommand = useIncidentStore((s) => s.sendCommand);
  const clearFeedback = useIncidentStore((s) => s.clearFeedback);

  const devices = useTelemetryStore((s) => s.devices);
  const telemetryData = useTelemetryStore((s) => s.data);
  const lastReceivedAt = useTelemetryStore((s) => s.lastReceivedAt);
  const selectDrone = useTelemetryStore((s) => s.select);
  const panToDrone = useTelemetryStore((s) => s.panTo);

  const [filter, setFilter] = useState<'active' | 'closed'>('active');
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<IncidentSeverity>('high');
  const [lat, setLat] = useState('18.5625');
  const [lon, setLon] = useState('73.6960');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [socketStatus, setSocketStatus] = useState<SocketStatus>(socketClient.status);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => socketClient.onStatus(setSocketStatus), []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!draftCoords) return;
    setLat(draftCoords.latitude.toFixed(6));
    setLon(draftCoords.longitude.toFixed(6));
    setShowForm(true);
    setFormError(null);
  }, [draftCoords]);

  const selected = incidents.find((i) => i.id === selectedId) ?? null;
  const isClosed = selected ? selected.status === 'resolved' || selected.status === 'cancelled' : false;

  useEffect(() => {
    if (!selected || isClosed) return;
    void loadCandidates(selected.id);
  }, [selected?.id, selected?.status, isClosed, loadCandidates]);

  const visibleIncidents = incidents.filter((i) => {
    const closed = i.status === 'resolved' || i.status === 'cancelled';
    return filter === 'active' ? !closed : closed;
  });

  const candidates = selected ? candidatesByIncident[selected.id] ?? [] : [];
  const hasEligible = candidates.some((c) => c.eligible);
  const assignedDroneData = selected?.assignedDroneId ? telemetryData[selected.assignedDroneId] : undefined;
  const assignedFreshness = selected?.assignedDroneId
    ? getTelemetryFreshness(
        assignedDroneData,
        lastReceivedAt[selected.assignedDroneId],
        socketStatus,
        now,
      )
    : null;
  const assignedMission = assignedDroneData?.flight_status?.mission;
  const assignedFlightStatus = assignedDroneData?.flight_status?.flight_status;
  const assignedInAir = assignedDroneData?.flight_status?.in_air === true;
  const assignedOutdated =
    assignedFreshness !== null &&
    (assignedFreshness.state === 'stale' ||
      assignedFreshness.state === 'disconnected' ||
      assignedFreshness.state === 'unavailable');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmed = title.trim();
    const parsedLat = Number(lat);
    const parsedLon = Number(lon);
    if (!trimmed) {
      setFormError('Incident title is required');
      return;
    }
    if (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90) {
      setFormError('Latitude must be between -90 and 90');
      return;
    }
    if (!Number.isFinite(parsedLon) || parsedLon < -180 || parsedLon > 180) {
      setFormError('Longitude must be between -180 and 180');
      return;
    }
    const created = await createIncident({
      title: trimmed,
      severity,
      latitude: parsedLat,
      longitude: parsedLon,
      description: description.trim() || undefined,
    });
    if (created) {
      setTitle('');
      setDescription('');
      setShowForm(false);
      setFilter('active');
    }
  };

  return (
    <aside className="cockpit-right" data-testid={TESTIDS.incidentPanel}>
      <section className="panel incident-header-panel">
        <div className="panel-title">
          <h2>Incidents ({incidents.filter((i) => i.status !== 'resolved' && i.status !== 'cancelled').length})</h2>
          <div className="row-actions">
            <button
              type="button"
              className={`btn btn-small ${placingOnMap ? 'btn-primary' : ''}`}
              data-testid={TESTIDS.incidentPickMap}
              onClick={() => setPlacingOnMap(!placingOnMap)}
            >
              {placingOnMap ? 'Click map…' : 'Pick on Map'}
            </button>
            <button
              type="button"
              className="btn btn-small btn-primary"
              data-testid={TESTIDS.incidentCreateToggle}
              onClick={() => {
                setShowForm((v) => !v);
                setFormError(null);
              }}
            >
              {showForm ? 'Close' : '+ New'}
            </button>
          </div>
        </div>

        {placingOnMap && (
          <div className="map-pick-hint">Click anywhere on the map to set incident coordinates.</div>
        )}

        {socketStatus !== 'connected' && (
          <div className="telemetry-warning" role="status">
            Socket {socketStatus} — live updates paused; incident state will re-sync on reconnect.
          </div>
        )}

        {feedback && (
          <div
            className={`feedback-banner feedback-${feedback.kind}`}
            data-testid={TESTIDS.incidentFeedback}
            role="status"
          >
            <span>{feedback.message}</span>
            <button type="button" className="toast-close" aria-label="Dismiss feedback" onClick={clearFeedback}>
              ×
            </button>
          </div>
        )}

        {showForm && (
          <form className="incident-form" data-testid={TESTIDS.incidentForm} onSubmit={handleSubmit}>
            <input
              type="text"
              placeholder="Incident title (e.g. Perimeter Breach)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid={TESTIDS.incidentInputTitle}
            />
            <div className="form-grid">
              <label>
                Severity
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}
                  data-testid={TESTIDS.incidentInputSeverity}
                >
                  <option value="critical">critical</option>
                  <option value="high">high</option>
                  <option value="medium">medium</option>
                  <option value="low">low</option>
                </select>
              </label>
              <label>
                Lat
                <input
                  type="number"
                  step="0.0001"
                  value={lat}
                  onChange={(e) => setLat(e.target.value)}
                  data-testid={TESTIDS.incidentInputLat}
                />
              </label>
              <label>
                Lon
                <input
                  type="number"
                  step="0.0001"
                  value={lon}
                  onChange={(e) => setLon(e.target.value)}
                  data-testid={TESTIDS.incidentInputLon}
                />
              </label>
            </div>
            <input
              type="text"
              placeholder="Notes / description (optional)"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              data-testid={TESTIDS.incidentInputDesc}
            />
            {formError && <div className="form-error">{formError}</div>}
            <button
              type="submit"
              className="btn btn-small btn-primary"
              data-testid={TESTIDS.incidentSubmit}
              disabled={busyAction !== null}
            >
              {busyAction === 'create' ? 'Creating…' : 'Create Incident'}
            </button>
          </form>
        )}

        <div className="filter-tabs" role="tablist">
          <button
            type="button"
            className={filter === 'active' ? 'active' : ''}
            onClick={() => setFilter('active')}
          >
            Active ({incidents.filter((i) => i.status !== 'resolved' && i.status !== 'cancelled').length})
          </button>
          <button
            type="button"
            className={filter === 'closed' ? 'active' : ''}
            onClick={() => setFilter('closed')}
          >
            Closed ({incidents.filter((i) => i.status === 'resolved' || i.status === 'cancelled').length})
          </button>
        </div>

        <ul className="incident-list" data-testid={TESTIDS.incidentList}>
          {visibleIncidents.map((inc) => (
            <li
              key={inc.id}
              data-testid={incidentRowTestId(inc.id)}
              className={`incident-row ${selected?.id === inc.id ? 'selected' : ''}`}
              onClick={() => selectIncident(inc.id)}
            >
              <div className="incident-row-top">
                <span className="incident-title">{inc.title}</span>
                <span className={`pill severity-${inc.severity}`}>{inc.severity}</span>
              </div>
              <div className="incident-row-meta">
                <span className={`pill inc-status-${inc.status}`}>{inc.status}</span>
                <span>{inc.assignedDroneId ?? 'unassigned'}</span>
                <span>{fmtTime(inc.createdAt)}</span>
              </div>
            </li>
          ))}
          {visibleIncidents.length === 0 && (
            <li className="muted">No {filter} incidents.</li>
          )}
        </ul>
      </section>

      {selected && (
        <section className="panel incident-detail" data-testid={TESTIDS.incidentDetail}>
          <div className="panel-title">
            <h2>{selected.title}</h2>
            <span className={`pill inc-status-${selected.status}`}>{selected.status}</span>
          </div>
          <div className="detail-meta">
            <div>
              <span className="muted">Coords:</span> {selected.latitude.toFixed(5)}, {selected.longitude.toFixed(5)}
            </div>
            <div>
              <span className="muted">Created:</span> {fmtTime(selected.createdAt)}
              {selected.dispatchedAt ? ` · Dispatched: ${fmtTime(selected.dispatchedAt)}` : ''}
            </div>
            {(selected.arrivedAt || selected.resolvedAt) && (
              <div>
                {selected.arrivedAt ? `Arrived: ${fmtTime(selected.arrivedAt)}` : ''}
                {selected.arrivedAt && selected.resolvedAt ? ' · ' : ''}
                {selected.resolvedAt ? `Resolved: ${fmtTime(selected.resolvedAt)}` : ''}
              </div>
            )}
          </div>

          {selected.assignedDroneId && (
            <div className="assigned-box">
              <div className="assigned-head">
                <strong>Assigned: {devices.find((d) => d.id === selected.assignedDroneId)?.name ?? selected.assignedDroneId}</strong>
                {assignedFreshness && (
                  <span className={`pill freshness-${assignedFreshness.state}`}>{assignedFreshness.state}</span>
                )}
              </div>
              <div className="assigned-meta" data-testid={TESTIDS.incidentEtaBadge}>
                <span>Status: {assignedFlightStatus ?? 'unknown'}</span>
                {assignedMission && !assignedOutdated && (
                  <span>
                    {' · '}
                    {selected.status === 'on_scene'
                      ? 'On scene (hovering)'
                      : `ETA ${Math.round(assignedMission.eta_seconds)}s (${Math.round(assignedMission.distance_remaining_m)}m)`}
                  </span>
                )}
                {assignedOutdated && <span> · Telemetry {assignedFreshness?.state} (ETA hidden)</span>}
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => {
                    if (!selected.assignedDroneId) return;
                    selectDrone(selected.assignedDroneId);
                    panToDrone(selected.assignedDroneId);
                  }}
                >
                  Focus Drone
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={!assignedInAir || assignedFlightStatus === 'returning' || Boolean(busyAction)}
                  onClick={() => selected.assignedDroneId && void sendCommand({ deviceId: selected.assignedDroneId, type: 'rth' })}
                >
                  RTH
                </button>
              </div>
            </div>
          )}

          {!isClosed && (
            <div className="dispatch-section">
              <div className="panel-title">
                <h2>Drone Candidates</h2>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={candidatesLoading}
                    onClick={() => void loadCandidates(selected.id)}
                  >
                    {candidatesLoading ? 'Loading…' : 'Refresh'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-small btn-primary"
                    data-testid={TESTIDS.incidentAutoDispatch}
                    disabled={
                      !hasEligible ||
                      selected.status === 'en_route' ||
                      selected.status === 'on_scene' ||
                      Boolean(busyAction) ||
                      candidatesLoading
                    }
                    onClick={() => void dispatchIncident(selected.id)}
                  >
                    {busyAction === `dispatch:${selected.id}` ? 'Dispatching…' : 'Auto-Dispatch'}
                  </button>
                </div>
              </div>

              {candidatesError && (
                <div className="form-error">Failed to load candidates: {candidatesError}</div>
              )}

              <ul className="candidate-list" data-testid={TESTIDS.incidentCandidates}>
                {candidates.map((c) => {
                  const alreadyOnThis =
                    selected.assignedDroneId === c.droneId &&
                    (selected.status === 'en_route' || selected.status === 'on_scene');
                  return (
                    <li
                      key={c.droneId}
                      data-testid={candidateRowTestId(c.droneId)}
                      className={`candidate-row ${c.eligible ? 'eligible' : 'ineligible'}`}
                    >
                      <div className="candidate-top">
                        <strong>{c.droneName}</strong>
                        <span className={`pill ${c.eligible ? 'pill-open' : 'severity-critical'}`}>
                          {c.eligible ? `score ${c.score}` : 'ineligible'}
                        </span>
                      </div>
                      <div className="candidate-metrics">
                        <span>{c.distanceMeters !== null ? `${Math.round(c.distanceMeters)}m` : '—'}</span>
                        <span>{c.batteryPercent !== null ? `${Math.round(c.batteryPercent)}%` : '—'} bat</span>
                        <span>{c.estimatedEtaSeconds !== null ? `ETA ${Math.round(c.estimatedEtaSeconds)}s` : '—'}</span>
                      </div>
                      <div className="candidate-reasons">{c.reasons.join(' · ')}</div>
                      <button
                        type="button"
                        className="btn btn-small"
                        data-testid={candidateDispatchTestId(c.droneId)}
                        disabled={!c.eligible || alreadyOnThis || Boolean(busyAction)}
                        onClick={() => void dispatchIncident(selected.id, c.droneId)}
                      >
                        {alreadyOnThis ? (selected.status === 'on_scene' ? 'On Scene' : 'En Route') : 'Dispatch'}
                      </button>
                    </li>
                  );
                })}
                {!candidatesLoading && !candidatesError && candidates.length === 0 && (
                  <li className="muted">No drones registered.</li>
                )}
              </ul>
            </div>
          )}

          {!isClosed && (
            <div className="incident-footer-actions">
              <button
                type="button"
                className="btn btn-small btn-primary"
                data-testid={TESTIDS.incidentResolve}
                disabled={Boolean(busyAction)}
                onClick={() => void updateIncident(selected.id, { status: 'resolved' })}
              >
                Resolve
              </button>
              <button
                type="button"
                className="btn btn-small btn-danger"
                data-testid={TESTIDS.incidentCancel}
                disabled={Boolean(busyAction)}
                onClick={() => void updateIncident(selected.id, { status: 'cancelled' })}
              >
                Cancel
              </button>
            </div>
          )}

          <div className="timeline-box">
            <h2>Timeline</h2>
            <ul className="timeline-list">
              {selected.timeline.slice(-5).reverse().map((ev, idx) => (
                <li key={`${ev.timestamp}-${idx}`}>
                  <span className="muted">{fmtTime(ev.timestamp)}</span> · {ev.message}
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
    </aside>
  );
}
