import express from 'express';
import type { AppRoute } from '../app';
import type { Store } from '../store';
import { getDistrict, listStates, searchDistricts } from './districts';

// ---------------------------------------------------------------------------
// Autopilot API (AUTOPILOT_ENABLED, on by default).
//
//   GET /api/districts/states          demo states with bundled district boundaries
//   GET /api/districts?state=&q=       districts of a state (searchable, no geometry)
//   GET /api/districts/:id             one district with its outline
// ---------------------------------------------------------------------------

export interface AutopilotRouteDeps {
  store: Store;
  producer: { send: (message: any, topic?: string) => Promise<void> };
}

export function autopilotRoutes(_deps: AutopilotRouteDeps): AppRoute {
  return () => {
    const r = express.Router();

    r.get('/api/districts/states', (_req, res) => { res.json(listStates()); });

    r.get('/api/districts', (req, res) => {
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!state) { res.status(400).json({ error: 'state is required, e.g. /api/districts?state=Karnataka' }); return; }
      res.json(searchDistricts(state, typeof req.query.q === 'string' ? req.query.q : ''));
    });

    r.get('/api/districts/:id', (req, res) => {
      const d = getDistrict(req.params.id);
      if (!d) { res.status(404).json({ error: 'District not found' }); return; }
      res.json(d);
    });

    return r;
  };
}
