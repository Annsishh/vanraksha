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
}

export function estimateCarbon(lostSqKm: number, tcPerHa = DEFAULT_CARBON_TC_PER_HA): CarbonEstimate {
  const lostHa = Math.max(0, lostSqKm) * 100;
  const carbonTonnes = lostHa * tcPerHa;
  const co2Tonnes = carbonTonnes * CO2_PER_C;
  return {
    lostHa,
    carbonTonnes,
    co2Tonnes,
    tcPerHa,
    method: `Lost ha × ${tcPerHa} t C/ha (India average, ISFR 2021) × 44/12 — upper-bound estimate`,
  };
}
