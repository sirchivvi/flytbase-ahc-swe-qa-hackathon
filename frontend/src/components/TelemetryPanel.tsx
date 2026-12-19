import { useEffect, useState } from 'react';
import { socketClient, type SocketStatus } from '../socket/socket-client';
import { useIncidentStore } from '../store/incident.store';
import { getTelemetryFreshness, useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';

const WIND_DIRS = ['N/A', 'calm', 'N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function fmt(v: number | undefined, unit: string, digits = 1): string {
  return v === undefined || Number.isNaN(v) ? '—' : `${v.toFixed(digits)} ${unit}`;
}

function windLabel(dir: number | undefined): string {
  if (dir === undefined) return '';
  return WIND_DIRS[dir + 1] ?? '';
}

export function TelemetryPanel() {
  const selected = useTelemetryStore((s) => s.selectedDeviceId);
  const devices = useTelemetryStore((s) => s.devices);
  const data = useTelemetryStore((s) => s.data);
  const lastReceivedAt = useTelemetryStore((s) => s.lastReceivedAt);
  const busyAction = useIncidentStore((s) => s.busyAction);
  const sendCommand = useIncidentStore((s) => s.sendCommand);

  const [socketStatus, setSocketStatus] = useState<SocketStatus>(socketClient.status);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => socketClient.onStatus(setSocketStatus), []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const device = devices.find((d) => d.id === selected);
  const droneId = device?.type === 'drone' ? device.id : device?.droneId;
  const dockId = device?.type === 'dock' ? device.id : device?.dockId;
  const drone = droneId ? data[droneId] : undefined;
  const dock = dockId ? data[dockId]?.dock : undefined;
  const pos = drone?.global_position;
  const wind = dock?.weather.wind;
  const status = drone?.flight_status?.flight_status ?? 'unknown';
  const inAir = drone?.flight_status?.in_air === true;
  const mission = drone?.flight_status?.mission;

  const freshness = getTelemetryFreshness(
    drone,
    droneId ? lastReceivedAt[droneId] : undefined,
    socketStatus,
    now,
  );
  const isOutdated = freshness.state === 'stale' || freshness.state === 'disconnected' || freshness.state === 'unavailable';

  const etaText = mission
    ? isOutdated
      ? `unavailable (${freshness.state})`
      : `${Math.round(mission.eta_seconds)}s · ${Math.round(mission.distance_remaining_m)}m`
    : '—';

  const rows: Array<{ label: string; value: string; testid: string }> = [
    { label: 'Battery', value: fmt(drone?.battery?.percent, '%', 0), testid: TESTIDS.telemetryBattery },
    { label: 'Altitude RLT', value: fmt(pos?.position.height, 'm'), testid: TESTIDS.telemetryAltRlt },
    { label: 'Altitude AGL', value: fmt(pos?.position.height, 'm'), testid: TESTIDS.telemetryAltAgl },
    { label: 'Altitude ASL', value: fmt(pos?.position.elevation, 'm'), testid: TESTIDS.telemetryAltAsl },
    { label: 'H-Speed', value: fmt(pos?.speed.horizontal, 'm/s'), testid: TESTIDS.telemetryHSpeed },
    { label: 'V-Speed', value: fmt(pos?.speed.vertical, 'm/s'), testid: TESTIDS.telemetryVSpeed },
    { label: 'Heading', value: fmt(drone?.attitude?.yaw, '°', 0), testid: TESTIDS.telemetryHeading },
    {
      label: 'Wind',
      value: wind ? `${windLabel(wind.direction)} ${wind.speed.toFixed(1)} m/s` : '—',
      testid: TESTIDS.telemetryWind,
    },
    { label: 'Dist. from home', value: fmt(pos?.home_position.distance, 'm', 0), testid: TESTIDS.telemetryHomeDistance },
    { label: 'Mission ETA', value: etaText, testid: TESTIDS.telemetryEta },
  ];

  return (
    <section className="panel">
      <h2 className="panel-title">
        <span>Drone Telemetry{device ? ` · ${device.name}` : ''}</span>
        <span className="telemetry-pills">
          <span data-testid={TESTIDS.telemetryFreshness} className={`pill freshness-${freshness.state}`}>
            {freshness.state}
          </span>
          <span data-testid={TESTIDS.statusFlight} className={`pill pill-${status}`}>
            {status}
          </span>
        </span>
      </h2>
      {isOutdated && droneId && (
        <div className="telemetry-warning" role="status">
          Telemetry is <strong>{freshness.state}</strong>
          {freshness.ageMs !== null ? ` (${Math.round(freshness.ageMs / 1000)}s old)` : ''} — values may not reflect live state.
        </div>
      )}
      <dl className={`telemetry ${isOutdated ? 'telemetry-stale' : ''}`}>
        {rows.map((r) => (
          <div key={r.testid} className="telemetry-row">
            <dt>{r.label}</dt>
            <dd data-testid={r.testid}>{r.value}</dd>
          </div>
        ))}
      </dl>
      {droneId && (
        <div className="telemetry-actions">
          <button
            type="button"
            className="btn btn-small"
            data-testid={TESTIDS.cmdHover}
            disabled={!inAir || status === 'inspecting' || status === 'landing' || Boolean(busyAction)}
            onClick={() => void sendCommand({ deviceId: droneId, type: 'hover' })}
          >
            Hover
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-testid={TESTIDS.cmdRth}
            disabled={!inAir || status === 'returning' || status === 'landing' || Boolean(busyAction)}
            onClick={() => void sendCommand({ deviceId: droneId, type: 'rth' })}
          >
            RTH
          </button>
          <button
            type="button"
            className="btn btn-small"
            data-testid={TESTIDS.cmdLand}
            disabled={!inAir || status === 'landing' || Boolean(busyAction)}
            onClick={() => void sendCommand({ deviceId: droneId, type: 'land' })}
          >
            Land
          </button>
        </div>
      )}
    </section>
  );
}
