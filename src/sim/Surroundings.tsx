import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { HALF_M, hash01, heightAt } from './geometry';
import { farForestLayout, leafTint, mistBanks, OUTER_STEP_M, outerHeightAt, smoothstep, WORLD_HALF_M } from './landscape';
import { farTreeGeometry, puffTexture } from './forest_assets';

// ---------------------------------------------------------------------------
// Everything around the simulated tile: rolling land that rises into the
// Western Ghats ridges, a band of forest past the tile's edge, valley mist,
// clouds and a few birds. Decoration only: none of it takes part in the
// simulation or catches the pointer.
// ---------------------------------------------------------------------------

const lin = (hex: string) => new THREE.Color(hex);

/** Land around the tile. Its grid lines fall on the tile's edges, where it matches the tile's ground exactly. */
export function OuterTerrain() {
  const geometry = useMemo(() => {
    const segs = Math.round((2 * WORLD_HALF_M) / OUTER_STEP_M);
    const g = new THREE.PlaneGeometry(2 * WORLD_HALF_M, 2 * WORLD_HALF_M, segs, segs);
    g.rotateX(-Math.PI / 2);
    const pos = g.getAttribute('position');
    const color = new Float32Array(pos.count * 3);
    const forestDark = lin('#21361a'), forestLight = lin('#3c5e2a'), shola = lin('#8b9550'), rock = lin('#6c6a5c');
    const c = new THREE.Color();
    for (let k = 0; k < pos.count; k++) {
      const x = pos.getX(k), z = pos.getZ(k);
      const inside = Math.abs(x) < HALF_M - 1 && Math.abs(z) < HALF_M - 1;
      // Under the tile the land drops away, so the tile's own ground always shows
      const y = inside ? heightAt(x, z) - 40 : outerHeightAt(x, z);
      pos.setY(k, y);
      const rise = y - heightAt(x, z);
      const n = hash01(Math.round(x / OUTER_STEP_M) * 92821 ^ Math.round(z / OUTER_STEP_M) * 68917);
      c.copy(forestDark).lerp(forestLight, 0.35 + 0.45 * n);
      // Shola grassland on the high ridge tops, a little bare rock on the highest
      c.lerp(shola, smoothstep(260, 430, rise) * 0.75);
      c.lerp(rock, smoothstep(470, 560, rise) * 0.4);
      color.set([c.r, c.g, c.b], k * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(color, 3));
    g.computeVertexNormals();
    return g;
  }, []);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} name="outer-terrain">
      <meshStandardMaterial vertexColors roughness={1} metalness={0} />
    </mesh>
  );
}

/** Forest continuing past the tile's edge, fading out into the hills. */
export function FarForest() {
  const layout = useMemo(() => farForestLayout(20), []);
  const geometry = useMemo(() => farTreeGeometry(), []);
  const ref = useRef<THREE.InstancedMesh>(null);
  useLayoutEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), c = new THREE.Color();
    layout.forEach((t, n) => {
      const k = (t.radius / 6.6) * 1.15;
      mesh.setMatrixAt(n, m.compose(p.set(t.x, t.y, t.z), q.setFromAxisAngle(up, hash01(t.cell * 7 + 1) * Math.PI * 2), s.set(k, t.height / 16, k)));
      const [r, g, b] = leafTint(t.cell + 900_000);
      mesh.setColorAt(n, c.setRGB(r, g, b));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [layout]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <instancedMesh ref={ref} args={[geometry, undefined, Math.max(1, layout.length)]} frustumCulled={false} name="far-forest">
      <meshStandardMaterial vertexColors roughness={0.9} metalness={0} />
    </instancedMesh>
  );
}

/** Mist lying in the valleys around the tile (Silent Valley is rarely without it). */
export function Mist({ cloudy }: { cloudy?: boolean }) {
  const banks = useMemo(() => mistBanks(14), []);
  const texture = useMemo(() => puffTexture(), []);
  const refs = useRef<(THREE.Sprite | null)[]>([]);
  useEffect(() => () => texture.dispose(), [texture]);
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    banks.forEach((b, k) => {
      const s = refs.current[k];
      if (s) s.position.set(b.x + Math.sin(t * 0.02 * b.speed + b.phase) * 70, b.y + Math.sin(t * 0.05 + b.phase) * 6, b.z + Math.cos(t * 0.015 * b.speed + b.phase) * 50);
    });
  });
  return (
    <group name="mist">
      {banks.map((b, k) => (
        <sprite key={k} ref={(s) => { refs.current[k] = s; }} position={[b.x, b.y, b.z]} scale={[b.size * 1.7, b.size * 0.55, 1]}>
          <spriteMaterial map={texture} color={cloudy ? '#cfd6db' : '#eef3f4'} transparent opacity={cloudy ? 0.55 : 0.42} depthWrite={false} fog />
        </sprite>
      ))}
    </group>
  );
}

/** Clouds: a few high fair-weather clouds, or a low monsoon deck over the forest when the pass is cloudy. */
export function Clouds({ cloudy }: { cloudy?: boolean }) {
  const texture = useMemo(() => puffTexture(), []);
  const puffs = useMemo(() => {
    const n = cloudy ? 34 : 10;
    return Array.from({ length: n }, (_, k) => {
      const h = (i: number) => hash01(k * 53 + i * 7 + (cloudy ? 1000 : 0));
      if (cloudy) {
        return { x: (h(1) - 0.5) * 4200, z: (h(2) - 0.5) * 4200, y: 400 + h(3) * 160, w: 520 + h(4) * 520, opacity: 0.7 + h(5) * 0.25 };
      }
      const a = h(1) * Math.PI * 2, d = 2600 + h(2) * 2800;
      return { x: Math.cos(a) * d, z: Math.sin(a) * d, y: 1100 + h(3) * 500, w: 900 + h(4) * 700, opacity: 0.5 + h(5) * 0.3 };
    });
  }, [cloudy]);
  const refs = useRef<(THREE.Sprite | null)[]>([]);
  useEffect(() => () => texture.dispose(), [texture]);
  useFrame(({ clock }) => {
    const drift = clock.elapsedTime * (cloudy ? 9 : 4);
    puffs.forEach((p, k) => {
      const s = refs.current[k];
      if (!s) return;
      const span = cloudy ? 4200 : 11000;
      s.position.x = ((p.x + drift + span / 2) % span + span) % span - span / 2;
    });
  });
  return (
    <group name={cloudy ? 'monsoon-clouds' : 'clouds'}>
      {puffs.map((p, k) => (
        <sprite key={k} ref={(s) => { refs.current[k] = s; }} position={[p.x, p.y, p.z]} scale={[p.w, p.w * 0.45, 1]}>
          <spriteMaterial map={texture} color={cloudy ? '#c3c9cf' : '#ffffff'} transparent opacity={p.opacity} depthWrite={false} fog={!cloudy} />
        </sprite>
      ))}
    </group>
  );
}

/** Two small flocks circling over the valley, wings flapping. */
export function Birds() {
  const flocks = useMemo(() => [
    { radius: 420, height: 150, speed: 0.05, phase: 0, birds: 7 },
    { radius: 760, height: 210, speed: -0.035, phase: 2.4, birds: 5 },
  ], []);
  const wing = useMemo(() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, -0.6, 0, 0, 0.7, 2.8, 0.2, 0.1], 3));
    g.computeVertexNormals();
    return g;
  }, []);
  const groups = useRef<(THREE.Group | null)[]>([]);
  const left = useRef<(THREE.Mesh | null)[]>([]);
  const right = useRef<(THREE.Mesh | null)[]>([]);
  const all = useMemo(() => flocks.flatMap((f, fi) => Array.from({ length: f.birds }, (_, i) => ({ f, fi, i }))), [flocks]);
  useEffect(() => () => wing.dispose(), [wing]);
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    all.forEach(({ f, i }, n) => {
      const g = groups.current[n];
      if (!g) return;
      const a = t * f.speed + f.phase - Math.sign(f.speed) * i * 0.018;
      const side = (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 7; // V formation
      const r = f.radius + side;
      g.position.set(Math.cos(a) * r, f.height + Math.sin(t * 0.7 + i) * 4 + Math.ceil(i / 2) * 2, Math.sin(a) * r);
      g.rotation.y = -a + (f.speed > 0 ? 0 : Math.PI); // face along the circle, whichever way the flock turns
      const flap = Math.sin(t * 7 + i * 1.3) * 0.55;
      if (left.current[n]) left.current[n]!.rotation.z = -flap;
      if (right.current[n]) right.current[n]!.rotation.z = Math.PI + flap;
    });
  });
  return (
    <group name="birds">
      {all.map((b, n) => (
        <group key={n} ref={(g) => { groups.current[n] = g; }}>
          <mesh ref={(m) => { left.current[n] = m; }} geometry={wing} scale={1.4}><meshStandardMaterial color="#1d1c19" side={THREE.DoubleSide} roughness={1} /></mesh>
          <mesh ref={(m) => { right.current[n] = m; }} geometry={wing} scale={1.4}><meshStandardMaterial color="#1d1c19" side={THREE.DoubleSide} roughness={1} /></mesh>
        </group>
      ))}
    </group>
  );
}
