// ---------------------------------------------------------------------------
// Carbon released by forest loss.
//
// Default density: India's forests hold 7,204 million tonnes of carbon over
// 71.38 Mha of forest cover (FSI, India State of Forest Report 2021) ≈ 101 t C/ha
// across all pools (above- and below-ground biomass, dead wood, litter, soil).
// Not all of that is released on clearing, so this is an upper-bound estimate.
// Override with CARBON_TC_PER_HA for a local value.
// ---------------------------------------------------------------------------

export const DEFAULT_CARBON_TC_PER_HA = Number(process.env.CARBON_TC_PER_HA) || 101;
export const CO2_PER_C = 44 / 12;

export interface CarbonEstimate {
  lostHa: number;
  carbonTonnes: number;
  co2Tonnes: number;
  tcPerHa: number;
  method: string;
  /** 'local' = biomass measured at this tile; 'national' = ISFR India average (all pools). */
  basis?: 'local' | 'national';
  /** Upper bound using the ISFR all-pools average (includes soil carbon, not all of which is released). */
  co2UpperTonnes?: number;
}

/**
 * CO₂ from forest loss. With `local` biomass carbon (t C/ha measured at the
 * tile) the estimate is site-specific: biomass is what clearing releases.
 * Without it, falls back to the ISFR national all-pools average as an upper bound.
 */
export function estimateCarbon(lostSqKm: number, tcPerHa = DEFAULT_CARBON_TC_PER_HA, local?: { tcPerHa: number; source: string } | null): CarbonEstimate {
  const lostHa = Math.max(0, lostSqKm) * 100;
  const upper = lostHa * tcPerHa * CO2_PER_C;
  if (local && Number.isFinite(local.tcPerHa)) {
    const carbonTonnes = lostHa * local.tcPerHa;
    return {
      lostHa, carbonTonnes, co2Tonnes: carbonTonnes * CO2_PER_C, tcPerHa: local.tcPerHa, basis: 'local', co2UpperTonnes: upper,
      method: `Lost ha × ${local.tcPerHa.toFixed(1)} t C/ha biomass carbon measured at this tile (${local.source}) × 44/12`,
    };
  }
  return {
    lostHa,
    carbonTonnes: lostHa * tcPerHa,
    co2Tonnes: upper,
    tcPerHa,
    basis: 'national',
    co2UpperTonnes: upper,
    method: `Lost ha × ${tcPerHa} t C/ha (India average, ISFR 2021) × 44/12 — upper-bound estimate`,
  };
}
