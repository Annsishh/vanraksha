// ---------------------------------------------------------------------------
// Grid maths for the risk map (pure, dependency-free, row-major, row 0 = north):
//   · edt              exact Euclidean distance to the nearest marked cell
//   · windowMean       mean over a square window (summed-area tables)
//   · hornSlopeDeg     slope (Horn's method)
//   · fillDepressions  Priority-Flood + epsilon, so every cell drains to the edge
//   · d8Accumulation   cells draining through each cell (steepest of 8 neighbours)
//   · drawLine         marks the cells along a line
//   · components8      labels groups of touching cells (8 neighbours)
// ---------------------------------------------------------------------------

const BIG = 1e20;

/** 1-D squared distance transform (Felzenszwalb & Huttenlocher). */
function dt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
  }
}

/**
 * Distance in cells from every cell to the nearest cell where mask = 1
 * (0 on marked cells). Infinity everywhere when nothing is marked.
 */
export function edt(mask: Uint8Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  let any = false;
  for (let i = 0; i < mask.length; i++) if (mask[i]) { any = true; break; }
  if (!any) return out.fill(Infinity);
  const n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  const tmp = new Float64Array(w * h);
  // columns
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = mask[y * w + x] ? 0 : BIG;
    dt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y];
  }
  // rows
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = tmp[y * w + x];
    dt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[y * w + x] = d[x] >= BIG / 2 ? Infinity : Math.sqrt(d[x]);
  }
  return out;
}

/** Mean of valid cells in the (2r+1)² window around each cell (NaN where the window has none). */
export function windowMean(values: ArrayLike<number>, valid: Uint8Array, w: number, h: number, r: number): Float32Array {
  const W = w + 1;
  const sum = new Float64Array(W * (h + 1)), cnt = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let rs = 0, rc = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (valid[i]) { rs += values[i]; rc++; }
      sum[(y + 1) * W + x + 1] = sum[y * W + x + 1] + rs;
      cnt[(y + 1) * W + x + 1] = cnt[y * W + x + 1] + rc;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const c = cnt[y1 * W + x1] - cnt[y0 * W + x1] - cnt[y1 * W + x0] + cnt[y0 * W + x0];
      const s = sum[y1 * W + x1] - sum[y0 * W + x1] - sum[y1 * W + x0] + sum[y0 * W + x0];
      out[y * w + x] = c > 0 ? s / c : NaN;
    }
  }
  return out;
}

/** Slope in degrees (Horn 1981). Missing neighbours (edge, no data) take the centre cell's value. */
export function hornSlopeDeg(z: ArrayLike<number>, valid: Uint8Array, w: number, h: number, cellM: number): Float32Array {
  const out = new Float32Array(w * h);
  const at = (x: number, y: number, c: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return c;
    const i = y * w + x;
    return valid[i] ? z[i] : c;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!valid[i]) { out[i] = NaN; continue; }
      const c = z[i];
      const a = at(x - 1, y - 1, c), b = at(x, y - 1, c), cc = at(x + 1, y - 1, c);
      const d = at(x - 1, y, c), f = at(x + 1, y, c);
      const g = at(x - 1, y + 1, c), hh = at(x, y + 1, c), ii = at(x + 1, y + 1, c);
      const dzdx = ((cc + 2 * f + ii) - (a + 2 * d + g)) / (8 * cellM);
      const dzdy = ((g + 2 * hh + ii) - (a + 2 * b + cc)) / (8 * cellM);
      out[i] = (Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * 180) / Math.PI;
    }
  }
  return out;
}

/** Min-heap of (priority, index). */
class MinHeap {
  private p: Float64Array;
  private ix: Int32Array;
  size = 0;
  constructor(capacity: number) { this.p = new Float64Array(capacity); this.ix = new Int32Array(capacity); }
  push(priority: number, index: number) {
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.p[parent] <= priority) break;
      this.p[i] = this.p[parent]; this.ix[i] = this.ix[parent];
      i = parent;
    }
    this.p[i] = priority; this.ix[i] = index;
  }
  pop(): number {
    const top = this.ix[0];
    const lastP = this.p[--this.size], lastI = this.ix[this.size];
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.p[child + 1] < this.p[child]) child++;
      if (this.p[child] >= lastP) break;
      this.p[i] = this.p[child]; this.ix[i] = this.ix[child];
      i = child;
    }
    this.p[i] = lastP; this.ix[i] = lastI;
    return top;
  }
}

const DX = [-1, 0, 1, -1, 1, -1, 0, 1];
const DY = [-1, -1, -1, 0, 0, 1, 1, 1];
const EPSILON_M = 1e-4;

/**
 * Raises pits and flats just enough that water can flow from every valid cell
 * to the grid edge or to a no-data cell (Priority-Flood + epsilon, Barnes 2014).
 */
export function fillDepressions(z: ArrayLike<number>, valid: Uint8Array, w: number, h: number): Float64Array {
  const n = w * h;
  const filled = new Float64Array(n);
  const done = new Uint8Array(n);
  const heap = new MinHeap(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!valid[i]) { done[i] = 1; continue; }
      let outlet = x === 0 || y === 0 || x === w - 1 || y === h - 1;
      for (let k = 0; k < 8 && !outlet; k++) {
        const xx = x + DX[k], yy = y + DY[k];
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && !valid[yy * w + xx]) outlet = true;
      }
      if (outlet) { filled[i] = z[i]; done[i] = 1; heap.push(z[i], i); }
    }
  }
  while (heap.size) {
    const c = heap.pop();
    const cx = c % w, cy = (c - cx) / w;
    for (let k = 0; k < 8; k++) {
      const xx = cx + DX[k], yy = cy + DY[k];
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (done[j]) continue;
      done[j] = 1;
      filled[j] = z[j] <= filled[c] ? filled[c] + EPSILON_M : z[j];
      heap.push(filled[j], j);
    }
  }
  return filled;
}

/**
 * Number of cells draining through each cell (itself included), each cell
 * sending its water to its steepest lower neighbour. Use on a filled surface.
 */
export function d8Accumulation(filled: Float64Array, valid: Uint8Array, w: number, h: number): Float32Array {
  const n = w * h;
  const receiver = new Int32Array(n).fill(-1);
  const order: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    order.push(i);
    const x = i % w, y = (i - x) / w;
    let best = -1, bestDrop = 0;
    for (let k = 0; k < 8; k++) {
      const xx = x + DX[k], yy = y + DY[k];
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (!valid[j]) continue;
      const drop = (filled[i] - filled[j]) / (DX[k] && DY[k] ? Math.SQRT2 : 1);
      if (drop > bestDrop) { bestDrop = drop; best = j; }
    }
    receiver[i] = best;
  }
  order.sort((a, b) => filled[b] - filled[a]);
  const acc = new Float32Array(n);
  for (const i of order) {
    acc[i] += 1;
    if (receiver[i] >= 0) acc[receiver[i]] += acc[i];
  }
  return acc;
}

/** Marks the cells along the segment (x0,y0)→(x1,y1), in cell coordinates (may be fractional or off the grid). */
export function drawLine(mask: Uint8Array, w: number, h: number, x0: number, y0: number, x1: number, y1: number): void {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2));
  for (let s = 0; s <= steps; s++) {
    const x = Math.floor(x0 + ((x1 - x0) * s) / steps), y = Math.floor(y0 + ((y1 - y0) * s) / steps);
    if (x >= 0 && y >= 0 && x < w && y < h) mask[y * w + x] = 1;
  }
}

/** Labels groups of touching marked cells (8 neighbours). Labels start at 1; 0 = unmarked. */
export function components8(mask: Uint8Array, w: number, h: number): { labels: Int32Array; count: number } {
  const labels = new Int32Array(w * h);
  let count = 0;
  const stack: number[] = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || labels[s]) continue;
    labels[s] = ++count;
    stack.push(s);
    while (stack.length) {
      const c = stack.pop()!;
      const cx = c % w, cy = (c - cx) / w;
      for (let k = 0; k < 8; k++) {
        const xx = cx + DX[k], yy = cy + DY[k];
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (mask[j] && !labels[j]) { labels[j] = count; stack.push(j); }
      }
    }
  }
  return { labels, count };
}
