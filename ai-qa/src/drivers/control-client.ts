export interface ApiDroneSnapshot {
  id: string;
  status: string;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
  mission?: {
    incidentId?: string;
    target: { latitude: number; longitude: number };
    distance_remaining_m: number;
    eta_seconds: number;
  } | null;
}

export interface ApiSimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, ApiDroneSnapshot>;
}

export interface ApiIncident {
  id: string;
  title: string;
  severity: string;
  status: string;
  latitude: number;
  longitude: number;
  assignedDroneId: string | null;
  createdAt: number;
  dispatchedAt: number | null;
  arrivedAt: number | null;
  resolvedAt: number | null;
}

export interface ApiCandidate {
  droneId: string;
  droneName: string;
  eligible: boolean;
  score: number;
  reasons: string[];
  distanceMeters: number | null;
  estimatedEtaSeconds: number | null;
  batteryPercent: number | null;
}

export class ControlClient {
  constructor(private readonly baseUrl: string) {}

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  async ok<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const { status, data } = await this.call<T & { error?: string }>(method, path, body);
    if (status < 200 || status >= 300) {
      throw new Error(`${method} ${path} failed (${status}): ${data?.error ?? JSON.stringify(data)}`);
    }
    return data;
  }

  health(): Promise<{ status: string; simulator: string; video: string; uptime: number }> {
    return this.ok('GET', '/api/health');
  }

  simState(): Promise<ApiSimSnapshot> {
    return this.ok('GET', '/api/control/state');
  }

  simControl(action: 'start' | 'stop' | 'reset', speed?: number): Promise<ApiSimSnapshot> {
    return this.ok('POST', '/api/control/sim', { action, ...(speed !== undefined ? { speed } : {}) });
  }

  command(deviceId: string, type: string, target?: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> {
    return this.ok('POST', '/api/control/command', { deviceId, type, ...(target ? { target } : {}) });
  }

  injectFault(kind: string, opts: { deviceId?: string; seconds?: number; value?: number } = {}): Promise<unknown> {
    return this.ok('POST', '/api/control/fault', { kind, ...opts });
  }

  clearFaults(): Promise<unknown> {
    return this.ok('DELETE', '/api/control/fault');
  }

  listIncidents(): Promise<{ incidents: ApiIncident[] }> {
    return this.ok('GET', '/api/incidents');
  }

  createIncident(req: {
    title: string;
    severity?: string;
    latitude: number;
    longitude: number;
    description?: string;
  }): Promise<{ incident: ApiIncident }> {
    return this.ok('POST', '/api/incidents', req);
  }

  clearIncidents(): Promise<unknown> {
    return this.ok('DELETE', '/api/incidents');
  }

  candidates(incidentId: string): Promise<{ candidates: ApiCandidate[] }> {
    return this.ok('GET', `/api/incidents/${encodeURIComponent(incidentId)}/candidates`);
  }

  async resetWorld(speed = 5): Promise<void> {
    await this.clearFaults();
    await this.clearIncidents();
    await this.simControl('reset');
    await this.simControl('start', speed);
  }
}
