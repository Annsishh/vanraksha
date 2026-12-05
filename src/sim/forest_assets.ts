import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { COVER, type Cover } from '../../backend/sim/model';
import { hash01 } from './geometry';
import type { Species } from './landscape';

// ---------------------------------------------------------------------------
// Meshes, materials and textures for the 3D forest. Trees are built once per
// species and drawn instanced, so the look costs little per tree:
//  - crowns are clusters of jittered lobes with soft "foliage" normals and
//    vertex shading (dark underneath, sunlit on top), tinted per tree;
//  - crowns sway in the wind in the vertex shader (no per-frame CPU work).
// ---------------------------------------------------------------------------

const lin = (hex: string) => new THREE.Color(hex); // sRGB hex → linear working colour

/** Shared wind clock (seconds) for every swaying crown. */
export const windClock = { value: 0 };

interface Lobe { x: number; y: number; z: number; r: number; sy?: number }
interface CrownBox { cx: number; cy: number; cz: number; bottom: number; top: number }

function lobeGeometry(l: Lobe, seed: number, crown: CrownBox, leaf: THREE.Color): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(l.r, 0);
  g.deleteAttribute('uv');
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const sy = l.sy ?? 1;
  for (let k = 0; k < pos.count; k++) {
    const x = pos.getX(k), y = pos.getY(k), z = pos.getZ(k);
    // The geometry is unindexed: copies of one corner get the same jitter, so the lobe stays closed
    const key = (Math.round(x * 997) * 73856093) ^ (Math.round(y * 997) * 19349663) ^ (Math.round(z * 997) * 83492791) ^ seed;
    const j = 0.8 + 0.34 * hash01(key);
    pos.setXYZ(k, l.x + x * j, l.y + y * j * sy, l.z + z * j);
  }
  const normal = new Float32Array(pos.count * 3), color = new Float32Array(pos.count * 3);
  const v = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3();
  for (let k = 0; k < pos.count; k++) {
    v.set(pos.getX(k), pos.getY(k), pos.getZ(k));
    // Soft foliage light: normals point mostly out of the whole crown, a little out of the lobe
    a.set(v.x - crown.cx, (v.y - crown.cy) * 1.25, v.z - crown.cz).normalize();
    b.set(v.x - l.x, v.y - l.y, v.z - l.z).normalize();
    a.multiplyScalar(0.65).addScaledVector(b, 0.35).normalize();
    normal.set([a.x, a.y, a.z], k * 3);
    // Darker under the crown and deep inside it, bright where the sun reaches the top
    const up = THREE.MathUtils.clamp((v.y - crown.bottom) / (crown.top - crown.bottom), 0, 1);
    const out = THREE.MathUtils.clamp(Math.hypot(v.x - crown.cx, v.z - crown.cz) / 6, 0, 1);
    const shade = (0.5 + 0.58 * up * up * (3 - 2 * up)) * (0.85 + 0.15 * out);
    color.set([leaf.r * shade, leaf.g * shade, leaf.b * shade], k * 3);
  }
  g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  return g;
}

function trunkGeometry(height: number, r0: number, r1: number, bark: THREE.Color): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r1, r0, height, 6, 1, true).translate(0, height / 2, 0).toNonIndexed();
  g.deleteAttribute('uv');
  const pos = g.getAttribute('position');
  const color = new Float32Array(pos.count * 3);
  for (let k = 0; k < pos.count; k++) {
    const s = 0.5 + 0.5 * (pos.getY(k) / height); // damp, darker base
    color.set([bark.r * s, bark.g * s, bark.b * s], k * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  return g;
}

const ring = (n: number, radius: number, y: (k: number) => number, r: (k: number) => number, sy: number, turn = 0): Lobe[] =>
  Array.from({ length: n }, (_, k) => {
    const a = (k / n) * Math.PI * 2 + turn;
    const d = radius * (0.85 + 0.3 * hash01(k * 31 + n));
    return { x: Math.cos(a) * d, z: Math.sin(a) * d, y: y(k), r: r(k), sy };
  });

interface SpeciesDef { trunk: [height: number, r0: number, r1: number]; lobes: Lobe[]; leaf: string }

export const SPECIES: Record<Species, SpeciesDef> = {
  // Round evergreen broadleaf: the bulk of the canopy
  0: {
    trunk: [9.5, 0.75, 0.32], leaf: '#38602a',
    lobes: [
      { x: 0, y: 13, z: 0, r: 5.3, sy: 0.88 },
      ...ring(4, 3.7, (k) => 12.2 + (k % 2 ? 1.0 : -0.3), (k) => 4.1 + (k % 3 === 0 ? 0.35 : 0), 0.85, 0.4),
      { x: 0.6, y: 16.3, z: -0.4, r: 3.2, sy: 0.85 },
    ],
  },
  // Narrow, layered crown
  1: {
    trunk: [8, 0.6, 0.28], leaf: '#2a5030',
    lobes: [
      { x: 0, y: 9.5, z: 0, r: 4.6, sy: 0.8 },
      { x: 0.5, y: 13, z: 0.3, r: 3.9, sy: 0.85 },
      { x: -0.4, y: 16.2, z: -0.2, r: 3, sy: 0.85 },
      { x: 0.2, y: 19, z: 0.1, r: 2, sy: 0.9 },
    ],
  },
  // Emergent giant: a tall bare trunk and a wide, flat umbrella above the canopy
  2: {
    trunk: [24, 1.05, 0.45], leaf: '#4c7233',
    lobes: [
      { x: 0, y: 26.6, z: 0, r: 6, sy: 0.55 },
      ...ring(5, 6.2, (k) => 25.8 + (k % 2 ? 0.8 : -0.3), () => 4.6, 0.6, 0.2),
    ],
  },
};

/** Height (m, in the tree's own frame) where the crown starts: everything above sways. */
export const SWAY_FROM: Record<Species, number> = { 0: 8, 1: 6, 2: 22 };

/** One tree of a species: trunk and crown in one mesh, with vertex colours. */
export function treeGeometry(s: Species): THREE.BufferGeometry {
  const def = SPECIES[s];
  const bottom = Math.min(...def.lobes.map((l) => l.y - l.r));
  const top = Math.max(...def.lobes.map((l) => l.y + l.r * (l.sy ?? 1)));
  const crown: CrownBox = { cx: 0, cz: 0, cy: (bottom + top) / 2, bottom, top };
  const leaf = lin(def.leaf);
  const parts = [trunkGeometry(...def.trunk, lin('#4b3626')), ...def.lobes.map((l, k) => lobeGeometry(l, s * 7919 + k * 104729, crown, leaf))];
  const merged = mergeGeometries(parts)!;
  parts.forEach((p) => p.dispose());
  return merged;
}

/** A cheap tree for the decorative forest around the tile (sized by the instance scale). */
export function farTreeGeometry(): THREE.BufferGeometry {
  const leaf = lin('#3a6229');
  const crown: CrownBox = { cx: 0, cy: 15, cz: 0, bottom: 9, top: 21 };
  const parts = [
    trunkGeometry(11, 0.7, 0.35, lin('#45321f')),
    lobeGeometry({ x: 0, y: 15, z: 0, r: 6.6, sy: 0.9 }, 11, crown, leaf),
  ];
  const merged = mergeGeometries(parts)!;
  parts.forEach((p) => p.dispose());
  return merged;
}

/** Paint cylinder faces: `cap` for the flat ends (cut wood), `side` for the bark. */
function woodColours(g: THREE.BufferGeometry, isCap: (n: THREE.Vector3) => boolean, cap: string, side: string): THREE.BufferGeometry {
  const nrm = g.getAttribute('normal');
  const c1 = lin(cap), c2 = lin(side), n = new THREE.Vector3();
  const color = new Float32Array(nrm.count * 3);
  for (let k = 0; k < nrm.count; k++) {
    const c = isCap(n.set(nrm.getX(k), nrm.getY(k), nrm.getZ(k))) ? c1 : c2;
    color.set([c.r, c.g, c.b], k * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  return g;
}

/** A stump with a pale, freshly cut top. */
export function stumpGeometry(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.72, 0.95, 1.2, 8).translate(0, 0.6, 0).toNonIndexed();
  g.deleteAttribute('uv');
  return woodColours(g, (n) => n.y > 0.9, '#d2ab72', '#5a4030');
}

/** Length of a felled log (m): it lies on the ground in the direction the tree fell (+z, its own frame). */
export const LOG_LEN = 8.5;
export function logGeometry(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.42, 0.56, LOG_LEN, 8).rotateX(Math.PI / 2).translate(0, 0.5, 1.2 + LOG_LEN / 2).toNonIndexed();
  g.deleteAttribute('uv');
  return woodColours(g, (n) => Math.abs(n.z) > 0.9, '#c99f66', '#5e4431');
}

/** A burnt, branchless snag. */
export function snagGeometry(): THREE.BufferGeometry {
  const trunk = new THREE.CylinderGeometry(0.22, 0.62, 8, 6, 1, true).translate(0, 4, 0).toNonIndexed();
  const stub = new THREE.CylinderGeometry(0.08, 0.2, 2.4, 5, 1, true).rotateZ(-0.9).translate(0.9, 5.6, 0).toNonIndexed();
  for (const g of [trunk, stub]) g.deleteAttribute('uv');
  const merged = mergeGeometries([trunk, stub])!;
  trunk.dispose(); stub.dispose();
  return woodColours(merged, () => false, '#000000', '#1b1614');
}

/**
 * Standard material whose vertices above `swayFrom` sway in the wind. Each tree gets its own
 * phase from its position, so the canopy ripples instead of moving in lockstep.
 */
export function windyMaterial(swayFrom: number, amount = 0.03): THREE.MeshLambertMaterial {
  // Lambert, not Standard: leaves overlap several deep on screen, and this is the cheapest lit material
  // that still takes the sun, its shadows, the sky light and the haze
  const m = new THREE.MeshLambertMaterial({ vertexColors: true });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uWind = windClock;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uWind;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec2 wSeed = instanceMatrix[3].xz;
#else
  vec2 wSeed = vec2(0.0);
#endif
  float wH = max(position.y - ${swayFrom.toFixed(2)}, 0.0);
  float wS = sin(uWind * 1.05 + wSeed.x * 0.021 + wSeed.y * 0.017) + 0.4 * sin(uWind * 2.4 + wSeed.x * 0.071 - wSeed.y * 0.05);
  transformed.xz += vec2(1.0, 0.6) * wS * wH * ${amount.toFixed(4)};`);
  };
  m.customProgramCacheKey = () => `vr-wind-${swayFrom}-${amount}`;
  return m;
}

// ── Ground textures ──────────────────────────────────────────────────────────

interface PatternSpec { base: string; vary: number; specks: [colour: string, share: number][]; bands?: number }

const PATTERNS: Record<Cover, PatternSpec> = {
  [COVER.FOREST]: { base: '#2b391f', vary: 0.2, specks: [['#423b21', 0.18], ['#1b2513', 0.14], ['#4f6b2c', 0.05]] },
  [COVER.FELLED]: { base: '#7a5a39', vary: 0.22, specks: [['#bb945e', 0.08], ['#47321f', 0.12], ['#5a7131', 0.07]] },
  [COVER.BARE]: { base: '#b2683c', vary: 0.2, specks: [['#8b4d2b', 0.14], ['#d0905d', 0.1], ['#8e8984', 0.03]], bands: 5 },
  [COVER.PIT_WATER]: { base: '#1c4650', vary: 0.08, specks: [] },
  [COVER.BURNED]: { base: '#25211e', vary: 0.25, specks: [['#5f5953', 0.22], ['#0d0b0a', 0.14], ['#80401c', 0.012]] },
  [COVER.ROAD]: { base: '#9a6a48', vary: 0.14, specks: [['#7b5137', 0.2], ['#b88a62', 0.12], ['#6f6b63', 0.03]] },
  [COVER.GRASS]: { base: '#8c9852', vary: 0.2, specks: [['#6c7a3b', 0.2], ['#a9b268', 0.1]] },
};

const rgbOf = (hex: string) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** A small, seamlessly tiling texture for one kind of ground (forest floor, fresh soil, ash…). */
export function groundPattern(cover: Cover, size = 64): HTMLCanvasElement {
  const spec = PATTERNS[cover];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const base = rgbOf(spec.base), specks = spec.specks.map(([c, p]) => [rgbOf(c), p] as const);
  const TAU = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      // Periodic noise (whole waves across the tile), so neighbouring tiles join without seams
      const n = 0.5 * Math.sin(TAU * (2 * u + v) + cover) * Math.cos(TAU * (3 * v - u))
        + 0.3 * Math.sin(TAU * (5 * u - 2 * v) + 1.7) + 0.2 * Math.cos(TAU * (7 * v + 3 * u));
      let rgb = base;
      const h = hash01((y * size + x) * 2654435761 + cover * 97);
      let acc = 0;
      for (const [c, p] of specks) { acc += p; if (h < acc) { rgb = c; break; } }
      let f = 1 + spec.vary * n * 0.8 + (hash01(y * 7919 + x * 104729 + cover) - 0.5) * spec.vary * 0.5;
      if (spec.bands) f *= 0.9 + 0.1 * Math.sin(TAU * spec.bands * v);
      const o = (y * size + x) * 4;
      img.data[o] = rgb[0] * f; img.data[o + 1] = rgb[1] * f; img.data[o + 2] = rgb[2] * f; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** Soft, lumpy white puff for mist and clouds (alpha fades to nothing at the edge). */
export function puffTexture(size = 128): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  for (let i = 0; i < 11; i++) {
    const cx = size / 2 + (hash01(i * 31 + 1) - 0.5) * size * 0.38, cy = size / 2 + (hash01(i * 31 + 2) - 0.5) * size * 0.26;
    const r = size * (0.16 + 0.15 * hash01(i * 31 + 3));
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, 'rgba(255,255,255,0.42)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
