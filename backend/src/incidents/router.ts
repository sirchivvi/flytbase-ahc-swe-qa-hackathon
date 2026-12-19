import { Router } from 'express';
import type { CreateIncidentRequest, DispatchRequest, IncidentSeverity } from '@cockpit/protocol';
import { IncidentError, type IncidentStore } from './store.js';

const SAMPLE_TEMPLATES: Array<{ title: string; severity: IncidentSeverity; dLat: number; dLon: number }> = [
  { title: 'Perimeter Intrusion', severity: 'critical', dLat: 0.0022, dLon: 0.0018 },
  { title: 'Thermal Anomaly Detected', severity: 'high', dLat: -0.0018, dLon: 0.0025 },
  { title: 'Fence Sensor Triggered', severity: 'medium', dLat: 0.0015, dLon: -0.0021 },
  { title: 'Asset Inspection Request', severity: 'low', dLat: -0.0012, dLon: -0.0014 },
];

export function incidentRouter(store: IncidentStore): Router {
  const r = Router();
  let sampleIdx = 0;

  const handle = (res: import('express').Response, fn: () => unknown | Promise<unknown>) => {
    Promise.resolve(fn())
      .then((body) => res.json(body))
      .catch((err) => {
        if (err instanceof IncidentError) {
          return res.status(err.statusCode).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
        }
        return res.status(502).json({ error: (err as Error).message });
      });
  };

  r.get('/', (_req, res) => {
    res.json({ incidents: store.list() });
  });

  r.post('/', (req, res) => {
    try {
      const incident = store.create((req.body ?? {}) as CreateIncidentRequest);
      res.status(201).json({ incident });
    } catch (err) {
      if (err instanceof IncidentError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  r.delete('/', (_req, res) => {
    store.clear();
    res.json({ incidents: [] });
  });

  r.post('/simulate', (req, res) => {
    const body = (req.body ?? {}) as Partial<CreateIncidentRequest>;
    const tpl = SAMPLE_TEMPLATES[sampleIdx++ % SAMPLE_TEMPLATES.length];
    const baseLat = typeof body.latitude === 'number' && Number.isFinite(body.latitude) ? body.latitude : 18.5613;
    const baseLon = typeof body.longitude === 'number' && Number.isFinite(body.longitude) ? body.longitude : 73.6944;
    try {
      const incident = store.create({
        title: typeof body.title === 'string' && body.title.trim() ? body.title : tpl.title,
        description: body.description ?? 'Simulated field incident',
        severity: body.severity ?? tpl.severity,
        latitude: baseLat + tpl.dLat,
        longitude: baseLon + tpl.dLon,
      });
      res.status(201).json({ incident });
    } catch (err) {
      if (err instanceof IncidentError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  r.get('/:id', (req, res) => {
    const incident = store.get(req.params.id);
    if (!incident) return res.status(404).json({ error: 'incident not found' });
    return res.json({ incident });
  });

  r.get('/:id/candidates', (req, res) => {
    return handle(res, async () => ({ candidates: await store.candidates(req.params.id) }));
  });

  r.post('/:id/dispatch', (req, res) => {
    const body = (req.body ?? {}) as DispatchRequest;
    const droneId = typeof body.droneId === 'string' && body.droneId.trim() ? body.droneId.trim() : undefined;
    return handle(res, () => store.dispatch(req.params.id, droneId));
  });

  r.patch('/:id', (req, res) => {
    const body = (req.body ?? {}) as { status?: 'resolved' | 'cancelled'; note?: string };
    return handle(res, () => ({ incident: store.update(req.params.id, body) }));
  });

  return r;
}
