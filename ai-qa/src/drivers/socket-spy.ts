import { io, type Socket } from 'socket.io-client';

export interface TelemetryAnomaly {
  timestamp: number;
  message: string;
}

/**
 * Independent WebSocket spy observing backend broadcasts from the outside.
 * Tracks message volume, alerts, incident updates, and invariant violations.
 */
export class SocketSpy {
  private socket: Socket | null = null;
  private counts = new Map<string, number>();
  private runCounts = new Map<string, number>();
  private lastIncidents: unknown[] = [];
  private alerts: Array<{ topic: string; payload: unknown }> = [];
  private anomalies: TelemetryAnomaly[] = [];
  private runAnomalies: TelemetryAnomaly[] = [];

  resetRun(): void {
    this.runCounts.clear();
    this.runAnomalies = [];
  }

  runSummary() {
    return {
      runTopicsObserved: this.runCounts.size,
      runMessages: [...this.runCounts.values()].reduce((a, b) => a + b, 0),
      runIncidentBroadcasts: this.runCounts.get('incidents') ?? 0,
      runAnomalies: this.runAnomalies.slice(),
    };
  }

  connect(apiUrl: string, orgId = 'flytbase'): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = io(apiUrl, { auth: { 'org-id': orgId }, transports: ['websocket'], reconnection: true });
      this.socket = s;
      let resolved = false;
      let closed = false;

      const timer = setTimeout(() => {
        if (!resolved) reject(new Error('SocketSpy connect timeout'));
      }, 10_000);

      s.on('connect', () => {
        s.emit('Subscribe', { topic: 'devices' });
        s.emit('Subscribe', { topic: 'incidents' });
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          resolve();
        }
      });

      s.on('disconnect', (reason) => {
        if (closed) return;
        if (reason === 'io server disconnect') {
          setTimeout(() => {
            if (this.socket === s && !closed) s.connect();
          }, 1000);
        }
      });

      s.on('connect_error', (err) => {
        if (!resolved) {
          clearTimeout(timer);
          resolved = true;
          reject(err);
          return;
        }
        if (!s.active && !closed) {
          setTimeout(() => {
            if (this.socket === s && !s.connected && !closed) s.connect();
          }, 1500);
        }
      });

      // Wrap close() flag via socket property
      const origClose = s.close.bind(s);
      s.close = () => {
        closed = true;
        return origClose();
      };

      s.onAny((topic: string, payload: unknown) => {
        this.counts.set(topic, (this.counts.get(topic) ?? 0) + 1);
        this.runCounts.set(topic, (this.runCounts.get(topic) ?? 0) + 1);
        if (topic === 'devices' && Array.isArray(payload)) {
          for (const d of payload as Array<{ id: string; type: string }>) {
            const attrs =
              d.type === 'drone'
                ? ['heartbeat', 'global_position', 'battery', 'flight_status', 'alerts']
                : ['heartbeat', 'dock'];
            for (const a of attrs) s.emit('Subscribe', { topic: `${orgId}/${d.id}/telemetry/${a}` });
          }
        } else if (topic === 'incidents' && Array.isArray(payload)) {
          this.lastIncidents = payload;
        } else if (topic.endsWith('/alerts')) {
          this.alerts.push({ topic, payload });
        } else if (topic.endsWith('/battery')) {
          const b = payload as { percent?: number };
          if (typeof b.percent === 'number' && (b.percent < 0 || b.percent > 100 || Number.isNaN(b.percent))) {
            const anomaly = { timestamp: Date.now(), message: `Invalid battery percent on ${topic}: ${b.percent}` };
            this.anomalies.push(anomaly);
            this.runAnomalies.push(anomaly);
          }
        } else if (topic.endsWith('/global_position')) {
          const gp = payload as { position?: { latitude?: number; longitude?: number } };
          if (
            !gp.position ||
            !Number.isFinite(gp.position.latitude) ||
            !Number.isFinite(gp.position.longitude)
          ) {
            const anomaly = { timestamp: Date.now(), message: `Invalid coordinates on ${topic}` };
            this.anomalies.push(anomaly);
            this.runAnomalies.push(anomaly);
          }
        }
      });
    });
  }

  summary() {
    return {
      totalTopicsObserved: this.counts.size,
      totalMessages: [...this.counts.values()].reduce((a, b) => a + b, 0),
      incidentBroadcasts: this.counts.get('incidents') ?? 0,
      latestIncidentCount: this.lastIncidents.length,
      alertCount: this.alerts.length,
      alerts: this.alerts.slice(),
      anomalies: this.anomalies.slice(),
    };
  }

  close(): void {
    this.socket?.disconnect();
    this.socket = null;
  }
}
