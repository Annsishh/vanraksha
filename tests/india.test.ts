import { describe, expect, it } from 'vitest';
import {
  BORDER_MARGIN_KM, INDIA_BORDER, INDIA_BOX, INDIA_CENTER, INDIA_EXTENT,
  inIndia, inIndiaBox, insideIndiaBorder, kmToIndiaBorder,
} from '../src/lib/india';

// [lat, lng]
const INDIA: Record<string, [number, number]> = {
  Delhi: [28.61, 77.21],
  'Nagarhole (Karnataka)': [12.05, 76.15],
  Srinagar: [34.08, 74.8],
  Leh: [34.16, 77.58],
  Tawang: [27.59, 91.86],
  'Kibithu (easternmost village)': [28.28, 97.02],
  'Port Blair': [11.62, 92.73],
  'Kavaratti (Lakshadweep)': [10.566, 72.64],
  'Minicoy (Lakshadweep)': [8.28, 73.05],
  'Indira Point (southern tip)': [6.8, 93.85],
  Kanyakumari: [8.09, 77.54],
  'Rann of Kutch': [23.9, 69.7],
  'Sundarbans (West Bengal)': [21.9, 88.85],
  'Bitra (Lakshadweep, not in the outline)': [11.6, 72.17],
  'Chowra (Nicobar, not in the outline)': [8.45, 93.03],
};

// India's official claims: these must be inside the drawn outline itself, not just within the margin
const CLAIMED: Record<string, [number, number]> = {
  'Gilgit (Gilgit-Baltistan)': [35.92, 74.31],
  'Muzaffarabad (PoK)': [34.37, 73.47],
  'Aksai Chin': [35.2, 79.5],
  'Shaksgam valley': [36.0, 76.5],
  Siachen: [35.4, 77.1],
};

const ABROAD: Record<string, [number, number]> = {
  Lahore: [31.55, 74.34],
  Karachi: [24.86, 67.01],
  Kathmandu: [27.72, 85.32],
  Dhaka: [23.81, 90.41],
  Colombo: [6.93, 79.85],
  Thimphu: [27.47, 89.64],
  Lhasa: [29.65, 91.11],
  Mandalay: [21.97, 96.08],
  'Malé': [4.18, 73.51],
  'Bay of Bengal': [15.0, 88.0],
  'Arabian Sea': [15.0, 65.0],
  London: [51.5, -0.13],
  'New York': [40.71, -74.0],
  'Null Island': [0, 0],
};

describe('inIndia', () => {
  it.each(Object.entries(INDIA))('%s is in India', (_, [lat, lng]) => {
    expect(inIndia(lat, lng)).toBe(true);
  });

  it.each(Object.entries(CLAIMED))('%s is inside the outline (India’s official map)', (_, [lat, lng]) => {
    expect(insideIndiaBorder(lat, lng)).toBe(true);
    expect(inIndia(lat, lng)).toBe(true);
  });

  it.each(Object.entries(ABROAD))('%s is not in India', (_, [lat, lng]) => {
    expect(inIndia(lat, lng)).toBe(false);
  });

  it('rejects coordinates that are not numbers', () => {
    expect(inIndia(Number.NaN, 77)).toBe(false);
    expect(inIndia(28, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('never refuses a place right at the border: within 5 km of the outline still counts', () => {
    // ~3 km into Pakistan beside the Attari–Wagah crossing: outside the outline but within the margin
    const wagah: [number, number] = [31.6, 74.53];
    expect(insideIndiaBorder(...wagah)).toBe(false);
    expect(kmToIndiaBorder(...wagah)).toBeLessThanOrEqual(BORDER_MARGIN_KM);
    expect(inIndia(...wagah)).toBe(true);
    // ~20 km on, on the edge of Lahore, it no longer counts
    expect(kmToIndiaBorder(31.58, 74.38)).toBeGreaterThan(BORDER_MARGIN_KM);
    expect(inIndia(31.58, 74.38)).toBe(false);
  });

  it('measures the distance to the outline in kilometres', () => {
    expect(kmToIndiaBorder(...INDIA_CENTER)).toBeGreaterThan(300); // central India is far from any border or coast
    expect(kmToIndiaBorder(31.55, 74.34)).toBeGreaterThan(10); // Lahore
    expect(kmToIndiaBorder(31.55, 74.34)).toBeLessThan(40);
  });
});

describe('the map box and the outline', () => {
  it('the outline reaches India’s official extremes', () => {
    const [[s, w], [n, e]] = INDIA_EXTENT;
    expect(n).toBeGreaterThanOrEqual(37); // northern tip of J&K (Gilgit-Baltistan) as India draws it
    expect(s).toBeLessThan(6.8); // Indira Point
    expect(w).toBeLessThan(68.2); // Kutch
    expect(e).toBeGreaterThan(97.3); // Arunachal Pradesh
  });

  it('the box the maps are locked to holds all of India with room to spare', () => {
    const [[s, w], [n, e]] = INDIA_EXTENT;
    const [[bs, bw], [bn, be]] = INDIA_BOX;
    for (const gap of [s - bs, w - bw, bn - n, be - e]) expect(gap).toBeGreaterThanOrEqual(0.5);
    expect(inIndiaBox(...INDIA_CENTER)).toBe(true);
    expect(insideIndiaBorder(...INDIA_CENTER)).toBe(true);
    expect(inIndiaBox(51.5, -0.13)).toBe(false);
  });

  it('the outline data is well formed and small enough to ship with the dashboard', () => {
    let points = 0;
    for (const ring of INDIA_BORDER) {
      expect(ring.length).toBeGreaterThanOrEqual(3);
      const first = ring[0], last = ring[ring.length - 1];
      expect(first[0] === last[0] && first[1] === last[1]).toBe(false); // open rings: Leaflet closes them
      for (const [lng, lat] of ring) {
        expect(inIndiaBox(lat, lng)).toBe(true);
      }
      points += ring.length;
    }
    expect(INDIA_BORDER.length).toBeGreaterThan(20); // the mainland plus the Andaman & Nicobar and Lakshadweep islands
    expect(points).toBeLessThan(4000);
  });
});
