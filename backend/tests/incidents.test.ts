import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { INCIDENTS_TOPIC, topic } from '@cockpit/protocol';
import type { Command, DeviceInfo, Incident } from '@cockpit/protocol';
import { createApp } from '../src/app';
import { rankCandidates } from '../src/incidents/selector';
import { IncidentError, IncidentStore } from '../src/incidents/store';
import { TelemetryCache } from '../src/incidents/telemetry-cache';

const HOME = { latitude: 18.5613, longitude: 73.6944 };

function seedDrone(
  cache: TelemetryCache,
  id: string,
  opts: { lat?: number; lon?: number; battery?: number; status?: string; incidentId?: string } = {},
) {
  const lat = opts.lat ?? HOME.latitude;
  const lon = opts.lon ?? HOME.longitude;
  cache.ingest(topic('flytbase', id, 'heartbeat'), {
    connected: true,
    system_time: 1000,
    device_heartbeat_timestamp: 1000,
  });
  cache.ingest(topic('flytbase', id, 'global_position'), {
    position: { latitude: lat, longitude: lon, height: 0, elevation: 560, gps_satellites: 18 },
    speed: { horizontal: 0, vertical: 0 },
    home_position: { latitude: HOME.latitude, longitude: HOME.longitude, distance: 0 },
    timestamp: 1000,
  });
  cache.ingest(topic('flytbase', id, 'battery'), {
    percent: opts.battery ?? 100,
    voltage: 25.2,
    temperature: 30,
    remaining_flight_time: 1000,
  });
  cache.ingest(topic('flytbase', id, 'flight_status'), {
    flight_status: opts.status ?? 'standby',
    mode: 'auto',
    in_air: (opts.status ?? 'standby') !== 'standby',
    armed: (opts.status ?? 'standby') !== 'standby',
    mission: opts.incidentId ? { incidentId: opts.incidentId, target: { latitude: lat, longitude: lon }, distance_remaining_m: 0, eta_seconds: 0 } : null,
  });
}

describe('rankCandidates (deterministic selector)', () => {
  const devices: DeviceInfo[] = [
    { id: 'dock-1', type: 'dock', name: 'Dock 1', droneId: 'drone-1' },
    { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
    { id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' },
    { id: 'drone-3', type: 'drone', name: 'Drone 3', dockId: 'dock-3' },
  ];

  it('filters ineligible drones with clear reasons and ranks eligible drones deterministically', () => {
    let now = 10_000;
    const cache = new TelemetryCache(() => now);
    // drone-1: closest, full battery -> should win
    seedDrone(cache, 'drone-1', { lat: 18.5613, lon: 73.6944, battery: 95 });
    // drone-2: farther away, lower battery
    seedDrone(cache, 'drone-2', { lat: 18.5613, lon: 73.7044, battery: 60 });
    // drone-3: insufficient battery
    seedDrone(cache, 'drone-3', { lat: 18.5613, lon: 73.6944, battery: 10 });

    const ranked = rankCandidates(
      { id: 'inc-1', latitude: 18.562, longitude: 73.695 },
      devices,
      cache,
      [],
      { simConnected: true, now },
    );

    expect(ranked.map((c) => c.droneId)).toEqual(['drone-1', 'drone-2', 'drone-3']);
    expect(ranked[0].eligible).toBe(true);
    expect(ranked[1].eligible).toBe(true);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[2].eligible).toBe(false);
    expect(ranked[2].reasons.some((r) => r.startsWith('insufficient_battery'))).toBe(true);
  });

  it('rejects stale telemetry, simulator offline, busy drones, and already-assigned drones', () => {
    let now = 10_000;
    const cache = new TelemetryCache(() => now);
    seedDrone(cache, 'drone-1', { status: 'standby', battery: 90 });
    seedDrone(cache, 'drone-2', { status: 'en_route', battery: 90 });
    seedDrone(cache, 'drone-3', { status: 'standby', battery: 90 });

    const activeIncidents: Incident[] = [
      {
        id: 'inc-other',
        title: 'Other',
        severity: 'high',
        status: 'on_scene',
        latitude: 18.56,
        longitude: 73.69,
        assignedDroneId: 'drone-3',
        createdAt: 1000,
        updatedAt: 1000,
        dispatchedAt: 1000,
        arrivedAt: 2000,
        resolvedAt: null,
        timeline: [],
      },
    ];

    // Advance clock past 5000ms freshness threshold -> all telemetry becomes stale
    now += 6000;
    const stale = rankCandidates(
      { id: 'inc-1', latitude: 18.562, longitude: 73.695 },
      devices,
      cache,
      activeIncidents,
      { simConnected: true, now },
    );
    expect(stale.every((c) => !c.eligible)).toBe(true);
    expect(stale.find((c) => c.droneId === 'drone-1')?.reasons.some((r) => r.startsWith('stale_telemetry'))).toBe(true);
    expect(stale.find((c) => c.droneId === 'drone-2')?.reasons).toContain('busy_en_route');
    expect(stale.find((c) => c.droneId === 'drone-3')?.reasons).toContain('already_assigned');

    // Refresh drone-1, but mark simulator offline
    seedDrone(cache, 'drone-1', { status: 'standby', battery: 90 });
    const offline = rankCandidates(
      { id: 'inc-1', latitude: 18.562, longitude: 73.695 },
      devices,
      cache,
      activeIncidents,
      { simConnected: false, now },
    );
    expect(offline.find((c) => c.droneId === 'drone-1')?.eligible).toBe(false);
    expect(offline.find((c) => c.droneId === 'drone-1')?.reasons).toContain('simulator_offline');
  });
});

describe('IncidentStore (backend-owned state transitions)', () => {
  function makeStore() {
    let now = 50_000;
    const published: Array<{ topic: string; payload: unknown }> = [];
    const commands: Command[] = [];
    const devices: DeviceInfo[] = [
      { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
      { id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' },
    ];
    const store = new IncidentStore({
      publish: (m) => published.push(m),
      devices: async () => devices,
      sendCommand: async (cmd) => {
        commands.push(cmd);
        return { ok: true };
      },
      isSimConnected: () => true,
      now: () => now,
    });
    seedDrone(store.telemetry, 'drone-1', { battery: 95 });
    seedDrone(store.telemetry, 'drone-2', { lat: 18.57, lon: 73.71, battery: 90 });
    return { store, published, commands, advance: (ms: number) => { now += ms; } };
  }

  it('creates, dispatches, transitions to on_scene on inspecting telemetry, and resolves', async () => {
    const { store, published, commands, advance } = makeStore();

    const inc = store.create({ title: 'Fence Breach', severity: 'critical', latitude: 18.562, longitude: 73.695 });
    expect(inc.status).toBe('open');
    expect(published[published.length - 1].topic).toBe(INCIDENTS_TOPIC);

    const res = await store.dispatch(inc.id);
    expect(res.chosen.droneId).toBe('drone-1');
    expect(res.incident.status).toBe('en_route');
    expect(res.incident.assignedDroneId).toBe('drone-1');
    expect(commands[0]).toEqual({
      deviceId: 'drone-1',
      type: 'dispatch',
      target: { latitude: 18.562, longitude: 73.695, incidentId: inc.id },
    });

    // Backend observes simulator telemetry reaching inspecting -> transitions incident to on_scene
    advance(2000);
    store.handleSimPublish({
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: {
        flight_status: 'inspecting',
        mode: 'auto',
        in_air: true,
        armed: true,
        mission: { incidentId: inc.id, target: { latitude: 18.562, longitude: 73.695 }, distance_remaining_m: 0, eta_seconds: 0 },
      },
    });
    expect(store.get(inc.id)?.status).toBe('on_scene');
    expect(store.get(inc.id)?.arrivedAt).toBe(52_000);

    // Operator marks resolved
    const resolved = store.update(inc.id, { status: 'resolved', note: 'All clear' });
    expect(resolved.status).toBe('resolved');
    expect(resolved.assignedDroneId).toBeNull();
    expect(resolved.timeline.some((e) => e.message === 'All clear')).toBe(true);
    await expect(store.dispatch(inc.id)).rejects.toBeInstanceOf(IncidentError);
  });

  it('reopens an en_route incident if the drone returns home before arriving', async () => {
    const { store, advance } = makeStore();
    const inc = store.create({ title: 'Smoke Plume', severity: 'high', latitude: 18.565, longitude: 73.698 });
    await store.dispatch(inc.id);
    expect(store.get(inc.id)?.status).toBe('en_route');

    advance(1000);
    store.handleSimPublish({
      topic: topic('flytbase', 'drone-1', 'alerts'),
      payload: { level: 'warning', code: 'AUTO_RTH_LOW_BATTERY', message: 'Drone 1 returning', timestamp: 51_000 },
    });
    store.handleSimPublish({
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: { flight_status: 'returning', mode: 'auto', in_air: true, armed: true, mission: null },
    });

    const updated = store.get(inc.id)!;
    expect(updated.status).toBe('open');
    expect(updated.assignedDroneId).toBeNull();
    expect(updated.timeline.some((e) => e.message.includes('reopened'))).toBe(true);
  });
});

describe('incidents HTTP + Socket integration', () => {
  const SIM_SECRET = 'sim-secret';
  let app: ReturnType<typeof createApp>;
  let baseUrl = '';

  beforeAll(async () => {
    app = createApp({
      simSharedSecret: SIM_SECRET,
      simUrl: 'http://127.0.0.1:1',
      corsOrigin: ['*'],
      orgId: 'flytbase',
      videoApiUrl: 'http://127.0.0.1:1',
      videoRtspInternal: 'rtsp://localhost:8554',
      videoWhepPublicUrl: 'http://localhost:8889',
      videoSampleFiles: ['/samples/sample-1.mp4'],
    });
    await new Promise<void>((r) => app.httpServer.listen(0, r));
    const addr = app.httpServer.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(() => {
    app.io.close();
    app.httpServer.close();
  });

  function connect(auth: Record<string, unknown>, ns = '/'): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = ioc(`${baseUrl}${ns}`, { auth, transports: ['websocket'], reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', (e) => reject(e));
    });
  }

  it('creates, simulates, updates, clears incidents and replays retained incidents over socket.io', async () => {
    const bad = await request(app.app).post('/api/incidents').send({ title: '' });
    expect(bad.status).toBe(400);

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ title: 'Gate Alert', severity: 'high', latitude: 18.562, longitude: 73.696 });
    expect(created.status).toBe(201);
    expect(created.body.incident).toMatchObject({ title: 'Gate Alert', severity: 'high', status: 'open' });

    const simmed = await request(app.app).post('/api/incidents/simulate').send({});
    expect(simmed.status).toBe(201);

    const listed = await request(app.app).get('/api/incidents');
    expect(listed.status).toBe(200);
    expect(listed.body.incidents).toHaveLength(2);

    // Late-joining browser receives retained incidents immediately upon Subscribe
    const client = await connect({ 'org-id': 'flytbase' });
    const replayed = new Promise<Incident[]>((r) => client.once(INCIDENTS_TOPIC, (p) => r(p as Incident[])));
    client.emit('Subscribe', { topic: INCIDENTS_TOPIC });
    const items = await replayed;
    expect(items).toHaveLength(2);

    const patched = await request(app.app)
      .patch(`/api/incidents/${created.body.incident.id}`)
      .send({ status: 'resolved', note: 'Verified safe' });
    expect(patched.status).toBe(200);
    expect(patched.body.incident.status).toBe('resolved');

    const cleared = await request(app.app).delete('/api/incidents');
    expect(cleared.status).toBe(200);
    expect(cleared.body.incidents).toEqual([]);
    client.close();
  });

  it('end-to-end: dispatches via API when simulator is connected and transitions on inspecting telemetry', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    // Mock sim HTTP calls on app.sim so we don't need a separate HTTP server
    vi.spyOn(app.sim, 'devices').mockResolvedValue([
      { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
    ]);
    const cmdSpy = vi.spyOn(app.sim, 'command').mockResolvedValue({ ok: true });

    seedDrone(app.incidents.telemetry, 'drone-1', { battery: 90, status: 'standby' });
    const created = await request(app.app)
      .post('/api/incidents')
      .send({ title: 'Roof Sensor', severity: 'critical', latitude: 18.563, longitude: 73.697 });
    const incId = created.body.incident.id as string;

    const cands = await request(app.app).get(`/api/incidents/${incId}/candidates`);
    expect(cands.status).toBe(200);
    expect(cands.body.candidates[0]).toMatchObject({ droneId: 'drone-1', eligible: true });

    const dispatched = await request(app.app).post(`/api/incidents/${incId}/dispatch`).send({});
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.incident.status).toBe('en_route');
    expect(cmdSpy).toHaveBeenCalledWith({
      deviceId: 'drone-1',
      type: 'dispatch',
      target: { latitude: 18.563, longitude: 73.697, incidentId: incId },
    });

    // Simulator publishes inspecting over /sim socket -> backend transitions incident to on_scene
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: {
        flight_status: 'inspecting',
        mode: 'auto',
        in_air: true,
        armed: true,
        mission: { incidentId: incId, target: { latitude: 18.563, longitude: 73.697 }, distance_remaining_m: 0, eta_seconds: 0 },
      },
    });
    await new Promise((r) => setTimeout(r, 50));

    const fetched = await request(app.app).get(`/api/incidents/${incId}`);
    expect(fetched.body.incident.status).toBe('on_scene');

    vi.restoreAllMocks();
    sim.close();
  });
});
