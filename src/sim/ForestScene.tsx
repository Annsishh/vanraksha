import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { Environment, OrbitControls, PerformanceMonitor, PointerLockControls, Sky } from '@react-three/drei';
import { Bloom, EffectComposer, N8AO, SMAA, ToneMapping, Vignette } from '@react-three/postprocessing';
import { ToneMappingMode } from 'postprocessing';
import * as THREE from 'three';
import { CELLS, COVER, GRID, type Cover, type World } from '../../backend/sim/model';
import { HALF_M, heightAt, type TreeSpot } from './geometry';
import { satelliteAt, scanLineZ } from './pass_anim';
import { walkStep, EYE_M } from './walk';
import { leafTint, speciesOf, type Species } from './landscape';
import { groundPattern, LOG_LEN, logGeometry, snagGeometry, stumpGeometry, SWAY_FROM, treeGeometry, windClock, windyMaterial } from './forest_assets';
import { Birds, Clouds, FarForest, Mist, OuterTerrain } from './Surroundings';

// ---------------------------------------------------------------------------
// The 3D forest: a 1.28 km tile of gentle hills, one instanced tree per forest
// cell (three species: round evergreens, narrow layered crowns, emergent
// giants), stumps and logs where trees were felled, charred snags where it
// burnt. Only instances whose cell changed are rewritten, so cutting stays
// smooth with ~16 000 trees. Around it: hills, ridges, mist, clouds, birds.
// ---------------------------------------------------------------------------

export interface GroundPointer {
  onDown?: (p: THREE.Vector3, e: ThreeEvent<PointerEvent>) => void;
  onMove?: (p: THREE.Vector3, e: ThreeEvent<PointerEvent>) => void;
  onUp?: (e: ThreeEvent<PointerEvent>) => void;
  onLeave?: () => void;
}

const tmp = {
  m: new THREE.Matrix4(), q: new THREE.Quaternion(), q2: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(),
  up: new THREE.Vector3(0, 1, 0), x: new THREE.Vector3(1, 0, 0), c: new THREE.Color(),
};
/** How long a chainsawed tree takes to fall (ms). */
export const FALL_MS = 1400;
/** Where the sun is (a mid-morning sun from the east): sky, light and shadows all agree. */
const SUN = new THREE.Vector3(0.74, 0.46, 0.38).normalize();

function placeMatrix(t: TreeSpot, scale = t.scale, tilt = 0): THREE.Matrix4 {
  tmp.q.setFromAxisAngle(tmp.up, t.rotation);
  // Falling: tip over around the base (the geometry's origin) in the tree's own direction (+z)
  if (tilt) tmp.q.multiply(tmp.q2.setFromAxisAngle(tmp.x, tilt));
  return tmp.m.compose(tmp.p.set(t.x, t.y, t.z), tmp.q, tmp.s.setScalar(scale));
}

/** A felled tree's log, lying where it fell (its own +z) and following the slope. */
function logMatrix(t: TreeSpot): THREE.Matrix4 {
  const reach = (1.2 + LOG_LEN * 0.7) * t.scale;
  const ex = t.x + Math.sin(t.rotation) * reach, ez = t.z + Math.cos(t.rotation) * reach;
  const pitch = -Math.atan2(heightAt(ex, ez) - t.y, reach);
  tmp.q.setFromAxisAngle(tmp.up, t.rotation).multiply(tmp.q2.setFromAxisAngle(tmp.x, pitch));
  return tmp.m.compose(tmp.p.set(t.x, t.y, t.z), tmp.q, tmp.s.set(t.scale, t.scale, t.scale));
}

/** Ground texture resolution: 8 px per 10 m cell. */
const GROUND_PX = GRID * 8;
/** Paint order of ground types (later ones cover the soft edges of earlier ones). */
const PAINT_ORDER: Cover[] = [COVER.FOREST, COVER.GRASS, COVER.FELLED, COVER.BARE, COVER.PIT_WATER, COVER.ROAD, COVER.BURNED];

function Ground({ geometry, world, world0, groundUrl, pointer }: { geometry: THREE.BufferGeometry; world: World; world0?: World; groundUrl?: string; pointer?: GroundPointer }) {
  const { canvas, texture, fills } = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = GROUND_PX; canvas.height = GROUND_PX;
    const ctx = canvas.getContext('2d')!;
    const fills = {} as Record<Cover, CanvasPattern>;
    for (const c of PAINT_ORDER) fills[c] = ctx.createPattern(groundPattern(c), 'repeat')!;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 8;
    return { canvas, texture, fills };
  }, []);
  // Seeded from the real tile: its true-colour Sentinel-2 picture is the ground
  const [photo, setPhoto] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    if (!groundUrl) { setPhoto(null); return; }
    const img = new Image();
    img.onload = () => setPhoto(img);
    img.src = groundUrl;
  }, [groundUrl]);
  useEffect(() => {
    const ctx = canvas.getContext('2d')!;
    const k = GROUND_PX / GRID, r = k * 0.74; // overlapping discs: clearings get soft, rounded edges, not 10 m steps
    const paint = (want: (i: number) => boolean) => {
      for (const cover of PAINT_ORDER) {
        ctx.beginPath();
        let any = false;
        for (let i = 0; i < CELLS; i++) {
          if (world.cover[i] !== cover || !want(i)) continue;
          const x = ((i % GRID) + 0.5) * k, y = (Math.floor(i / GRID) + 0.5) * k;
          ctx.moveTo(x + r, y);
          ctx.arc(x, y, r, 0, Math.PI * 2);
          any = true;
        }
        if (any) { ctx.fillStyle = fills[cover]; ctx.fill(); }
      }
    };
    if (photo && world0) {
      ctx.drawImage(photo, 0, 0, GROUND_PX, GROUND_PX);
      paint((i) => world.cover[i] !== world0.cover[i]); // only what changed since the picture
    } else {
      ctx.fillStyle = fills[COVER.FOREST];
      ctx.fillRect(0, 0, GROUND_PX, GROUND_PX);
      paint((i) => world.cover[i] !== COVER.FOREST);
    }
    texture.needsUpdate = true;
  }, [world, world0, photo, canvas, texture, fills]);
  useEffect(() => () => texture.dispose(), [texture]);

  return (
    <mesh
      geometry={geometry}
      receiveShadow
      name="ground"
      onPointerDown={pointer?.onDown && ((e) => pointer.onDown!(e.point, e))}
      onPointerMove={pointer?.onMove && ((e) => pointer.onMove!(e.point, e))}
      onPointerUp={pointer?.onUp}
      onPointerLeave={pointer?.onLeave}
    >
      <meshStandardMaterial map={texture} roughness={1} metalness={0} />
    </mesh>
  );
}

/** Flooded mine pits: a still, sky-reflecting surface just above the pit floor. */
function Water({ geometry, world }: { geometry: THREE.BufferGeometry; world: World }) {
  const hasWater = useMemo(() => world.cover.some((c) => c === COVER.PIT_WATER), [world]);
  const { canvas, texture } = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = GRID; canvas.height = GRID;
    const texture = new THREE.CanvasTexture(canvas); // a mask: smooth (bilinear) edges, cut at alphaTest
    return { canvas, texture };
  }, []);
  useEffect(() => {
    if (!hasWater) return;
    const img = new ImageData(GRID, GRID);
    for (let i = 0; i < CELLS; i++) {
      const v = world.cover[i] === COVER.PIT_WATER ? 255 : 0;
      img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
    }
    canvas.getContext('2d')!.putImageData(img, 0, 0);
    texture.needsUpdate = true;
  }, [world, hasWater, canvas, texture]);
  useEffect(() => () => texture.dispose(), [texture]);
  if (!hasWater) return null;
  return (
    <mesh geometry={geometry} position-y={0.8} name="pit-water">
      <meshStandardMaterial color="#21505c" roughness={0.05} metalness={0.25} alphaMap={texture} alphaTest={0.5} envMapIntensity={1.5} />
    </mesh>
  );
}

/** Thin outline of the 1.28 km tile the satellite analyses, just above the canopy. */
function TileOutline() {
  const line = useMemo(() => {
    const pts: THREE.Vector3[] = [];
    const edge = (x0: number, z0: number, x1: number, z1: number) => {
      for (let k = 0; k <= 64; k++) {
        const x = x0 + ((x1 - x0) * k) / 64, z = z0 + ((z1 - z0) * k) / 64;
        pts.push(new THREE.Vector3(x, heightAt(x, z) + 24, z));
      }
    };
    edge(-HALF_M, -HALF_M, HALF_M, -HALF_M); edge(HALF_M, -HALF_M, HALF_M, HALF_M);
    edge(HALF_M, HALF_M, -HALF_M, HALF_M); edge(-HALF_M, HALF_M, -HALF_M, -HALF_M);
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.Line(g, new THREE.LineBasicMaterial({ color: '#f5d76e', transparent: true, opacity: 0.8, fog: false }));
  }, []);
  return <primitive object={line} />;
}

const SPECIES_LIST: Species[] = [0, 1, 2];
/** Tilt of a chainsawed tree `ms` into its fall: accelerates like a real fall. */
const fallTilt = (ms: number) => { const p = Math.min(1, ms / FALL_MS); return (Math.PI / 2) * p * p; };

function Trees({ layout, world, falling }: { layout: TreeSpot[]; world: World; falling?: Map<number, number> }) {
  const meshes = useRef<(THREE.InstancedMesh | null)[]>([null, null, null]);
  const stumps = useRef<THREE.InstancedMesh>(null);
  const logs = useRef<THREE.InstancedMesh>(null);
  const snags = useRef<THREE.InstancedMesh>(null);
  const indexOfCell = useMemo(() => new Map(layout.map((t, n) => [t.cell, n])), [layout]);
  const species = useMemo(() => layout.map((t) => speciesOf(t)), [layout]);
  const tints = useMemo(() => layout.map((t) => leafTint(t.cell)), [layout]);
  /** Room in each species' mesh: every tree of that species. */
  const capacity = useMemo(() => SPECIES_LIST.map((s) => species.filter((x) => x === s).length), [species]);
  const geos = useMemo(() => ({
    trees: SPECIES_LIST.map((s) => treeGeometry(s)),
    stump: stumpGeometry(), log: logGeometry(), snag: snagGeometry(),
  }), []);
  const mats = useMemo(() => ({
    trees: SPECIES_LIST.map((s) => windyMaterial(SWAY_FROM[s], s === 2 ? 0.02 : 0.03)),
    wood: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 }),
  }), []);
  useEffect(() => () => {
    [...geos.trees, geos.stump, geos.log, geos.snag].forEach((g) => g.dispose());
    [...mats.trees, mats.wood].forEach((m) => m.dispose());
  }, [geos, mats]);
  /** Where each tree is drawn now: its index in its species' mesh, or -1 when it is gone. */
  const drawnAt = useRef<Int32Array>(new Int32Array(0));
  const ready = () => meshes.current.every(Boolean) && stumps.current && logs.current && snags.current;

  /**
   * Pack what exists into the front of each mesh and draw only that (mesh.count): standing and
   * still-falling trees, a stump and its log per felled tree, a snag per burnt one. Cut trees cost
   * nothing to draw, instead of being drawn invisibly (which halved the frame rate).
   */
  const rebuild = () => {
    if (!ready()) return;
    const next = [0, 0, 0];
    let st = 0, sn = 0;
    const drawn = new Int32Array(layout.length).fill(-1);
    const now = performance.now();
    layout.forEach((t, n) => {
      const cover = world.cover[t.cell];
      const start = falling?.get(t.cell);
      if (cover === COVER.FOREST || start !== undefined) {
        const s = species[n], k = next[s]++, mesh = meshes.current[s]!;
        mesh.setMatrixAt(k, placeMatrix(t, t.scale, start !== undefined ? fallTilt(now - start) : 0));
        const [r, g, b] = tints[n];
        mesh.setColorAt(k, tmp.c.setRGB(r, g, b));
        drawn[n] = k;
      } else if (cover === COVER.FELLED) {
        stumps.current!.setMatrixAt(st, placeMatrix(t, 1));
        logs.current!.setMatrixAt(st++, logMatrix(t));
      } else if (cover === COVER.BURNED) {
        snags.current!.setMatrixAt(sn++, placeMatrix(t, t.scale));
      }
    });
    SPECIES_LIST.forEach((s) => {
      const m = meshes.current[s]!;
      m.count = next[s];
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    });
    stumps.current!.count = st; logs.current!.count = st; snags.current!.count = sn;
    for (const m of [stumps.current!, logs.current!, snags.current!]) m.instanceMatrix.needsUpdate = true;
    drawnAt.current = drawn;
  };

  // Placement, and again whenever the forest changes (a few ms for ~16 000 trees)
  useLayoutEffect(rebuild, [layout, world, species, tints]);

  // Chainsaw: the tree tips over around its base, then lies as a log beside its stump
  useFrame(() => {
    if (!falling?.size || !ready()) return;
    const now = performance.now();
    let landed = false;
    const touched = new Set<number>();
    for (const [cell, start] of falling) {
      const n = indexOfCell.get(cell);
      if (n == null) { falling.delete(cell); continue; }
      if (now - start >= FALL_MS) { falling.delete(cell); landed = true; continue; }
      const k = drawnAt.current[n];
      if (k < 0) continue;
      meshes.current[species[n]]!.setMatrixAt(k, placeMatrix(layout[n], layout[n].scale, fallTilt(now - start)));
      touched.add(species[n]);
    }
    if (landed) rebuild(); // trees that hit the ground become a stump and a log
    else touched.forEach((s) => { meshes.current[s]!.instanceMatrix.needsUpdate = true; });
  });

  return (
    <group name="trees">
      {SPECIES_LIST.map((s) => (
        <instancedMesh key={s} ref={(m) => { meshes.current[s] = m; }} args={[geos.trees[s], mats.trees[s], Math.max(1, capacity[s])]}
          frustumCulled={false} castShadow receiveShadow name={`trees-${s}`} />
      ))}
      <instancedMesh ref={stumps} args={[geos.stump, mats.wood, Math.max(1, layout.length)]} frustumCulled={false} castShadow receiveShadow name="stumps" />
      <instancedMesh ref={logs} args={[geos.log, mats.wood, Math.max(1, layout.length)]} frustumCulled={false} castShadow receiveShadow name="logs" />
      <instancedMesh ref={snags} args={[geos.snag, mats.wood, Math.max(1, layout.length)]} frustumCulled={false} castShadow name="snags" />
    </group>
  );
}

/** Sun, sky light and the sky itself (which also lights the scene, so water reflects it). */
function Atmosphere({ cloudy }: { cloudy?: boolean }) {
  const light = useRef<THREE.DirectionalLight>(null);
  useLayoutEffect(() => { light.current?.shadow.camera.updateProjectionMatrix(); }, []);
  const sky = cloudy
    ? { turbidity: 14, rayleigh: 3.2, mieCoefficient: 0.012, mieDirectionalG: 0.7 }
    : { turbidity: 6.5, rayleigh: 1.4, mieCoefficient: 0.006, mieDirectionalG: 0.86 };
  const haze = cloudy ? '#a3acb3' : '#c4d1d8';
  const sun = SUN.toArray() as [number, number, number];
  return (
    <>
      <color attach="background" args={[haze]} />
      <fogExp2 attach="fog" args={[haze, cloudy ? 0.00042 : 0.0002]} />
      <Sky distance={10000} sunPosition={sun} {...sky} />
      <Environment key={cloudy ? 'cloudy' : 'clear'} frames={1} resolution={64} environmentIntensity={cloudy ? 0.4 : 0.45}>
        <Sky distance={500} sunPosition={sun} {...sky} />
      </Environment>
      <directionalLight ref={light} castShadow position={SUN.clone().multiplyScalar(1600).toArray() as [number, number, number]}
        intensity={cloudy ? 0.85 : 2.7} color={cloudy ? '#dde4ea' : '#ffdcb2'}
        shadow-mapSize={[2048, 2048]} shadow-camera-left={-920} shadow-camera-right={920} shadow-camera-top={920} shadow-camera-bottom={-920}
        shadow-camera-near={100} shadow-camera-far={3400} shadow-bias={-0.0004} shadow-normalBias={0.8} />
      <hemisphereLight args={[cloudy ? '#c6cfd8' : '#cfe2ff', '#26351c', cloudy ? 1.1 : 0.7]} />
    </>
  );
}

function WindClock() {
  useFrame((_, delta) => { windClock.value += Math.min(delta, 0.1); });
  return null;
}

/**
 * Walk mode: pointer lock + WASD at eye height, Shift to run, Esc to fly back.
 * The orbit camera's pose is saved on entry and restored on exit.
 */
function WalkControls({ onExit }: { onExit?: () => void }) {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3; update: () => void } | null;
  const keys = useRef({ forward: false, back: false, left: false, right: false, run: false });
  const euler = useMemo(() => new THREE.Euler(0, 0, 0, 'YXZ'), []);

  useEffect(() => {
    const saved = { pos: camera.position.clone(), quat: camera.quaternion.clone(), target: controls?.target.clone() };
    camera.position.set(0, heightAt(0, 0) + EYE_M, 60);
    camera.rotation.set(0, 0, 0, 'YXZ');
    const set = (e: KeyboardEvent, v: boolean) => {
      const k = keys.current;
      if (e.code === 'KeyW' || e.code === 'ArrowUp') k.forward = v;
      else if (e.code === 'KeyS' || e.code === 'ArrowDown') k.back = v;
      else if (e.code === 'KeyA' || e.code === 'ArrowLeft') k.left = v;
      else if (e.code === 'KeyD' || e.code === 'ArrowRight') k.right = v;
      else if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') k.run = v;
    };
    const down = (e: KeyboardEvent) => set(e, true), up = (e: KeyboardEvent) => set(e, false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      camera.position.copy(saved.pos);
      camera.quaternion.copy(saved.quat);
      if (controls && saved.target) { controls.target.copy(saved.target); controls.update(); }
    };
  }, []);

  useFrame((_, delta) => {
    euler.setFromQuaternion(camera.quaternion);
    const p = walkStep({ x: camera.position.x, z: camera.position.z }, euler.y, keys.current, Math.min(delta, 0.1), keys.current.run);
    camera.position.set(p.x, p.y, p.z);
  });

  return <PointerLockControls selector="#sim-scene" onUnlock={() => onExit?.()} />;
}

export interface ForestSceneProps {
  world: World;
  /** The starting forest (to repaint only what changed over the real ground picture). */
  world0?: World;
  /** Real Sentinel-2 picture to use as the ground, when the forest was seeded from the real tile. */
  groundUrl?: string;
  layout: TreeSpot[];
  /** Walk among the trees (pointer lock + WASD). */
  walk?: boolean;
  onWalkExit?: () => void;
  /** Chainsawed trees still falling: cell → start time (performance.now()). Mutated by the page. */
  falling?: Map<number, number>;
  pointer?: GroundPointer;
  /** Disable camera rotation with the left button (a painting tool is active). */
  painting?: boolean;
  /** Monsoon pass: a low cloud deck, grey light and thicker haze. */
  cloudy?: boolean;
  children?: React.ReactNode;
}

type Quality = 'high' | 'medium' | 'low';
/**
 * Measured on a MacBook Air (60 Hz): multisampling cost the most (4× at 1× sharpness: 54 fps;
 * 2× at 1.5×: 41 fps), so edges are smoothed with SMAA instead (1.3× sharpness + SMAA: 58 fps).
 * Ambient shading and glow are cheap; "low" drops them for older laptops.
 */
const SHARPNESS: Record<Quality, number> = { high: 1.3, medium: 1, low: 1 };

/** Ambient shading where crowns crowd together, a soft glow, a vignette and filmic colour. */
function Effects({ quality }: { quality: Quality }) {
  if (quality === 'low') {
    return (
      <EffectComposer key="low" multisampling={0} enableNormalPass={false}>
        <Vignette offset={0.3} darkness={0.5} />
        <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
      </EffectComposer>
    );
  }
  return (
    <EffectComposer key={quality} multisampling={0} enableNormalPass={false}>
      <N8AO halfRes aoRadius={6} distanceFalloff={1.3} intensity={2} quality="performance" color="#0a1609" />
      <Bloom mipmapBlur intensity={0.25} luminanceThreshold={0.86} luminanceSmoothing={0.25} />
      <Vignette offset={0.3} darkness={0.5} />
      <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
      <SMAA />
    </EffectComposer>
  );
}

export function ForestScene({ world, world0, groundUrl, layout, falling, pointer, painting, walk, onWalkExit, cloudy, children }: ForestSceneProps) {
  // Weaker laptops step down (sharpness, then ambient shading) so the forest stays smooth (aim: 60 fps)
  const [quality, setQuality] = useState<Quality>('high');
  const [watching, setWatching] = useState(false);
  useEffect(() => { const t = setTimeout(() => setWatching(true), 3000); return () => clearTimeout(t); }, []);
  // Dev builds only: lets a check force a quality level and time it
  useEffect(() => {
    if (!(import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV) return;
    const w = window as unknown as { __vrSimQuality?: (q?: Quality, hold?: boolean) => Quality };
    w.__vrSimQuality = (q, hold) => { if (hold) setWatching(false); if (q) setQuality(q); return q ?? quality; };
    return () => { delete w.__vrSimQuality; };
  }, [quality]);
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const dpr = Math.min(SHARPNESS[quality], ratio);
  const groundGeometry = useMemo(() => {
    const g = new THREE.PlaneGeometry(HALF_M * 2, HALF_M * 2, GRID, GRID);
    g.rotateX(-Math.PI / 2); // XY plane → XZ ground; UV v = 1 is north (z = −640), like texture row 0
    const pos = g.attributes.position;
    for (let k = 0; k < pos.count; k++) pos.setY(k, heightAt(pos.getX(k), pos.getZ(k)));
    g.computeVertexNormals();
    return g;
  }, []);
  useEffect(() => () => groundGeometry.dispose(), [groundGeometry]);

  return (
    <div id="sim-scene" className="absolute inset-0">
    <Canvas shadows="percentage" camera={{ position: [0, 400, 1000], fov: 50, near: 1, far: 16000 }} dpr={dpr}
      gl={{ antialias: false, powerPreference: 'high-performance', stencil: false }}
      onCreated={({ scene }) => {
        // Dev builds only: lets the headless-Chrome checks inspect the scene (software WebGL renders ~2 fps)
        if ((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV) (window as unknown as { __vrSimScene?: THREE.Scene }).__vrSimScene = scene;
      }}>
      <Atmosphere cloudy={cloudy} />
      <WindClock />
      <OuterTerrain />
      <FarForest />
      <Ground geometry={groundGeometry} world={world} world0={world0} groundUrl={groundUrl} pointer={pointer} />
      <Water geometry={groundGeometry} world={world} />
      <TileOutline />
      <Trees layout={layout} world={world} falling={falling} />
      <Mist cloudy={cloudy} />
      <Clouds cloudy={cloudy} />
      <Birds />
      {children}
      <Effects quality={quality} />
      {/* Judged only after a warm-up (shader compiles make the first seconds slow), with limits a 60 Hz screen can reach */}
      {watching && (
        <PerformanceMonitor flipflops={4} bounds={(hz) => [Math.round(hz * 0.7), Math.round(hz * 0.92)]}
          onDecline={() => setQuality((q) => (q === 'high' ? 'medium' : 'low'))}
          onIncline={() => setQuality((q) => (q === 'low' ? 'medium' : 'high'))} />
      )}
      {walk && <WalkControls onExit={onWalkExit} />}
      <OrbitControls
        makeDefault
        enabled={!walk}
        target={[0, 0, 0]}
        enableDamping
        maxPolarAngle={Math.PI * 0.46}
        minDistance={25}
        maxDistance={3200}
        mouseButtons={painting
          ? { LEFT: undefined as unknown as THREE.MOUSE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE }
          : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }}
      />
    </Canvas>
    </div>
  );
}

/** The clear-fell brush outline, following the pointer over the canopy. */
export function BrushRing({ at, radius, active }: { at: { x: number; z: number } | null; radius: number; active: boolean }) {
  if (!at) return null;
  return (
    <mesh position={[at.x, heightAt(at.x, at.z) + 22, at.z]} rotation-x={-Math.PI / 2} renderOrder={10}>
      <ringGeometry args={[Math.max(1, radius - 2.5), radius, 64]} />
      <meshBasicMaterial color={active ? '#f87171' : '#fbbf24'} transparent opacity={0.95} depthTest={false} fog={false} toneMapped={false} />
    </mesh>
  );
}

/**
 * Satellite pass: Sentinel crosses the sky north → south with a faint beam,
 * and a scan line sweeps the tile under it, looping until the pipeline answers.
 */
export function SatellitePass({ active }: { active: boolean }) {
  const sat = useRef<THREE.Group>(null);
  const line = useRef<THREE.Mesh>(null);
  const start = useRef(0);
  useEffect(() => { if (active) start.current = performance.now(); }, [active]);
  useFrame(() => {
    if (!active || !sat.current || !line.current) return;
    const t = performance.now() - start.current;
    const p = satelliteAt(t);
    sat.current.position.set(p.x, p.y, p.z);
    line.current.position.z = scanLineZ(t);
  });
  if (!active) return null;
  return (
    <>
      <group ref={sat} name="satellite">
        <mesh><boxGeometry args={[26, 14, 14]} /><meshStandardMaterial color="#d9dde3" metalness={0.6} roughness={0.35} /></mesh>
        {[-1, 1].map((side) => (
          <mesh key={side} position={[side * 42, 0, 0]}>
            <boxGeometry args={[52, 1.5, 20]} /><meshStandardMaterial color="#1e3a8a" emissive="#1d4ed8" emissiveIntensity={0.4} metalness={0.3} roughness={0.4} />
          </mesh>
        ))}
        {/* Field of view down to the ground */}
        <mesh position={[0, -360, 0]}>
          <coneGeometry args={[70, 720, 24, 1, true]} />
          <meshBasicMaterial color="#7dd3fc" transparent opacity={0.07} depthWrite={false} side={THREE.DoubleSide} />
        </mesh>
      </group>
      <mesh ref={line} name="scan-line" rotation-x={-Math.PI / 2} position-y={48} renderOrder={5}>
        <planeGeometry args={[HALF_M * 2 + 20, 14]} />
        <meshBasicMaterial color="#67e8f9" transparent opacity={0.55} depthTest={false} depthWrite={false} />
      </mesh>
    </>
  );
}
