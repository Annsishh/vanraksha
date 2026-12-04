import axios from 'axios';
import { DATA_API_BASE, type BBox, type Coords, type HttpClient } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Biomass carbon density at the tile, from the Harmonized Global Biomass map
// (Spawn et al. 2020, 300 m, on Planetary Computer as `hgb`). Replaces one
// national average for every place in India: an evergreen Western Ghats tile
// and a scrub tile at a Ballari mine hold very different amounts of carbon.
//
// Units: the COG stores MgC/ha × 10. Calibrated 2026-12-04 — central Amazon
// reads 1054 (= 105 MgC/ha, in line with published AGB carbon), Sahara reads 2.
// ---------------------------------------------------------------------------

export const HGB_SCALE = 0.1;

export interface BiomassCarbon {
  /** Above-ground biomass carbon, t C/ha (mean over sample points). */
  aboveTcPerHa: number;
  /** Below-ground (roots) biomass carbon, t C/ha. */
  belowTcPerHa: number;
  totalTcPerHa: number;
  samples: number;
  source: string;
}

/** Five points: centre + four quarter-points of the tile (HGB pixels are 300 m). */
export const samplePoints = (b: BBox): Coords[] => {
  const cx = (b.minLng + b.maxLng) / 2, cy = (b.minLat + b.maxLat) / 2;
  const dx = (b.maxLng - b.minLng) / 4, dy = (b.maxLat - b.minLat) / 4;
  return [{ lat: cy, lng: cx }, { lat: cy + dy, lng: cx - dx }, { lat: cy + dy, lng: cx + dx }, { lat: cy - dy, lng: cx - dx }, { lat: cy - dy, lng: cx + dx }];
};

export async function getBiomassCarbon(bbox: BBox, http: HttpClient = axios): Promise<BiomassCarbon> {
  const values = await Promise.all(samplePoints(bbox).map(async (p) => {
    try {
      const res = await http.get(`${DATA_API_BASE}/item/point/${p.lng.toFixed(5)},${p.lat.toFixed(5)}?collection=hgb&item=hgb&assets=aboveground&assets=belowground`, { timeout: 20000 });
      const [ag, bg] = (res.data?.values ?? []).map(Number);
      return Number.isFinite(ag) && Number.isFinite(bg) && ag >= 0 && bg >= 0 ? { ag: ag * HGB_SCALE, bg: bg * HGB_SCALE } : null;
    } catch { return null; }
  }));
  const ok = values.filter((v): v is { ag: number; bg: number } => !!v);
  if (!ok.length) throw new Error('Harmonized Global Biomass unavailable for this tile');
  const above = ok.reduce((a, v) => a + v.ag, 0) / ok.length;
  const below = ok.reduce((a, v) => a + v.bg, 0) / ok.length;
  return { aboveTcPerHa: above, belowTcPerHa: below, totalTcPerHa: above + below, samples: ok.length, source: 'Harmonized Global Biomass (Spawn et al. 2020), 300 m' };
}
