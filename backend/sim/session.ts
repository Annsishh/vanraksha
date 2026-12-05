import {
  PASS_DAYS, fromWireEvent, simDate, toWireEvent, worldAt, decodeCells, world0Of,
  type SimEvent, type SimProtectedArea, type SimSessionInfo, type SimTool, type World,
} from './model';
import type { Coords } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// A simulator session: one simulated tile, its cuts and its satellite clock.
// Sessions are plain JSON (stored in Redis); the forest itself is regenerated
// from the seed, so only the events are stored.
// ---------------------------------------------------------------------------

/**
 * Default demo location: Silent Valley, Kerala — inside the Western Ghats
 * World Heritage Site (WDPA status "Inscribed", which the pipeline treats as a
 * strictly protected area), outside Karnataka where the other demos are.
 */
export const DEFAULT_SIM_COORDS: Coords = {
  lat: Number(process.env.SIM_LAT) || 11.083,
  lng: Number(process.env.SIM_LNG) || 76.442,
};
export const DEFAULT_SIM_NAME = 'Silent Valley demo';
export const SIM_PREFIX = 'SIM · ';
/** Most events one session keeps (each brush stroke or batch of cuts is one event). */
export const MAX_EVENTS = 400;
/** Most pass summaries kept on the session. */
export const MAX_PASSES = 30;

export const simAoiId = (sessionId: string) => `sim_${sessionId}`;
export const newSessionId = () => `ses_${Math.random().toString(36).slice(2, 10)}`;

export function createSession(opts: {
  id?: string; name?: string; coords?: Coords; now?: Date; protectedAreas?: SimProtectedArea[];
} = {}): SimSessionInfo {
  const id = opts.id ?? newSessionId();
  const now = opts.now ?? new Date();
  const raw = (opts.name ?? '').trim().slice(0, 60) || DEFAULT_SIM_NAME;
  return {
    id,
    aoi_id: simAoiId(id),
    name: raw.startsWith(SIM_PREFIX) ? raw : `${SIM_PREFIX}${raw}`,
    seed: id,
    coords: opts.coords ?? DEFAULT_SIM_COORDS,
    startDate: now.toISOString().slice(0, 10),
    clockDay: 0,
    events: [],
    protectedAreas: opts.protectedAreas ?? [],
    passes: [],
    createdAt: now.toISOString(),
  };
}

export const sessionWorld0 = (s: Pick<SimSessionInfo, 'seed' | 'forestMask'>): World => world0Of(s);
export const sessionEvents = (s: Pick<SimSessionInfo, 'events'>): SimEvent[] => s.events.map(fromWireEvent);
export const worldOnDay = (s: SimSessionInfo, day: number): World => worldAt(sessionWorld0(s), sessionEvents(s), day);

/**
 * Adds a cut (validated). It happens the day after the last pass, so the next
 * pass is the first image to see it.
 */
export function addCut(s: SimSessionInfo, tool: SimTool, cellsB64: string): SimSessionInfo {
  if (s.events.length >= MAX_EVENTS) throw new Error(`Event limit of ${MAX_EVENTS} reached — reset the simulation`);
  const event = fromWireEvent({ day: s.clockDay + 1, tool, cells: cellsB64 });
  if (!event.cells.length) throw new Error('No cells in this cut');
  return { ...s, events: [...s.events, toWireEvent(event)] };
}

/** The session as it is during the next satellite pass (clock moved forward one revisit). */
export const startPass = (s: SimSessionInfo, days = PASS_DAYS): SimSessionInfo => ({ ...s, clockDay: s.clockDay + days });

/** Scene ids name the session and the sim day, e.g. sim-ses_ab12cd34-25 or sim-ses_ab12cd34--360. */
export const sceneIdFor = (s: Pick<SimSessionInfo, 'id'>, day: number) => `sim-${s.id}-${day}`;

export function parseSceneDay(s: Pick<SimSessionInfo, 'id'>, sceneId: string): number {
  const prefix = `sim-${s.id}-`;
  if (!sceneId.startsWith(prefix)) throw new Error(`Scene ${sceneId} is not part of simulation ${s.id}`);
  const day = Number(sceneId.slice(prefix.length));
  if (!Number.isInteger(day)) throw new Error(`Bad simulated scene id ${sceneId}`);
  return day;
}

/** Calendar date of a sim day. */
export const sessionDate = (s: Pick<SimSessionInfo, 'startDate'>, day: number) => simDate(s.startDate, day);

/** Number of cut cells in a base64 list (for validation messages). */
export const cellCount = (b64: string) => decodeCells(b64).length;
