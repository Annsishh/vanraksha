import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { OrbitControls, PerformanceMonitor, PointerLockControls, Sky } from '@react-three/drei';
import * as THREE from 'three';
import { CELLS, COVER, GRID, type Cover, type World } from '../../backend/sim/model';
import { GROUND_RGB, HALF_M, groundPixels, hash01, heightAt, type TreeSpot } from './geometry';
import { satelliteAt, scanLineZ } from './pass_anim';
import { walkStep, EYE_M } from './walk';

// ---------------------------------------------------------------------------
// The 3D forest: a 1.28 km tile of gentle hills, one instanced tree per forest
// cell, stumps where trees were felled. Only instances whose cell changed are
// rewritten, so cutting stays smooth with ~16 000 trees.
// ---------------------------------------------------------------------------

export interface GroundPointer {
  onDown?: (p: THREE.Vector3, e: ThreeEvent<PointerEvent>) => void;
  onMove?: (p: THREE.Vector3, e: ThreeEvent<PointerEvent>) => void;
  onUp?: (e: ThreeEvent<PointerEvent>) => void;
  onLeave?: () => void;
}

const HIDDEN = new THREE.Matrix4().makeScale(0, 0, 0);
const tmp = {
  m: new THREE.Matrix4(), q: new THREE.Quaternion(), q2: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(),
  up: new THREE.Vector3(0, 1, 0), x: new THREE.Vector3(1, 0, 0), c: new THREE.Color(),
};
/** How long a chainsawed tree takes to fall (ms). */
export const FALL_MS = 1400;

function placeMatrix(t: TreeSpot, scale = t.scale, tilt = 0): THREE.Matrix4 {
  tmp.q.setFromAxisAngle(tmp.up, t.rotation);
  // Falling: tip over around the base (the geometry's origin) in the tree's own direction
  if (tilt) tmp.q.multiply(tmp.q2.setFromAxisAngle(tmp.x, tilt));
  return tmp.m.compose(tmp.p.set(t.x, t.y, t.z), tmp.q, tmp.s.setScalar(scale));
}

/** Ground texture resolution: 4 px per 10 m cell, so the real Sentinel-2 picture stays sharp. */
const GROUND_PX = GRID * 4;

function Ground({ world, world0, groundUrl, pointer }: { world: World; world0?: World; groundUrl?: string; pointer?: GroundPointer }) {
  const geometry = useMemo(() => {
    const g = new THREE.PlaneGeometry(HALF_M * 2, HALF_M * 2, GRID, GRID);
    g.rotateX(-Math.PI / 2); // XY plane → XZ ground; UV v = 1 is north (z = −640), like texture row 0
    const pos = g.attributes.position;
    for (let k = 0; k < pos.count; k++) pos.setY(k, heightAt(pos.getX(k), pos.getZ(k)));
    g.computeVertexNormals();
    return g;
  }, []);
  const { canvas, cells, texture } = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = GROUND_PX; canvas.height = GROUND_PX;
    const cells = document.createElement('canvas');
    cells.width = GRID; cells.height = GRID;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return { canvas, cells, texture };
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
    if (photo && world0) {
      ctx.drawImage(photo, 0, 0, GROUND_PX, GROUND_PX);
      // Only what changed since the picture is repainted (cuts, pits, burns, roads)
      const k = GROUND_PX / GRID;
      for (let i = 0; i < CELLS; i++) {
        if (world.cover[i] === world0.cover[i]) continue;
        const [r, g, b] = GROUND_RGB[world.cover[i] as Cover];
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect((i % GRID) * k, Math.floor(i / GRID) * k, k, k);
      }
    } else {
      cells.getContext('2d')!.putImageData(new ImageData(groundPixels(world), GRID, GRID), 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(cells, 0, 0, GROUND_PX, GROUND_PX);
    }
    texture.needsUpdate = true;
  }, [world, world0, photo, canvas, cells, texture]);
  useEffect(() => () => { geometry.dispose(); texture.dispose(); }, [geometry, texture]);

  return (
    <mesh
      geometry={geometry}
      onPointerDown={pointer?.onDown && ((e) => pointer.onDown!(e.point, e))}
      onPointerMove={pointer?.onMove && ((e) => pointer.onMove!(e.point, e))}
      onPointerUp={pointer?.onUp}
      onPointerLeave={pointer?.onLeave}
    >
      <meshStandardMaterial map={texture} roughness={1} metalness={0} />
    </mesh>
  );
}

/** Forest beyond the simulated tile, so the tile doesn't float in the void. */
function Surroundings() {
  return (
    <mesh rotation-x={-Math.PI / 2} position-y={-RELIEF_FLOOR}>
      <planeGeometry args={[9000, 9000]} />
      <meshStandardMaterial color="#26421f" roughness={1} />
    </mesh>
  );
}
const RELIEF_FLOOR = 20;

/** Thin outline of the 1.28 km tile the satellite analyses. */
function TileOutline() {
  const line = useMemo(() => {
    const pts: THREE.Vector3[] = [];
    const edge = (x0: number, z0: number, x1: number, z1: number) => {
      for (let k = 0; k <= 64; k++) {
        const x = x0 + ((x1 - x0) * k) / 64, z = z0 + ((z1 - z0) * k) / 64;
        pts.push(new THREE.Vector3(x, heightAt(x, z) + 1.5, z));
      }
    };
    edge(-HALF_M, -HALF_M, HALF_M, -HALF_M); edge(HALF_M, -HALF_M, HALF_M, HALF_M);
    edge(HALF_M, HALF_M, -HALF_M, HALF_M); edge(-HALF_M, HALF_M, -HALF_M, -HALF_M);
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    return new THREE.Line(g, new THREE.LineBasicMaterial({ color: '#f5d76e', transparent: true, opacity: 0.85 }));
  }, []);
  return <primitive object={line} />;
}

function Trees({ layout, world, falling }: { layout: TreeSpot[]; world: World; falling?: Map<number, number> }) {
  const trunks = useRef<THREE.InstancedMesh>(null);
  const cones = useRef<THREE.InstancedMesh>(null);
  const blobs = useRef<THREE.InstancedMesh>(null);
  const stumps = useRef<THREE.InstancedMesh>(null);
  const snags = useRef<THREE.InstancedMesh>(null);
  const indexOfCell = useMemo(() => new Map(layout.map((t, n) => [t.cell, n])), [layout]);
  /** Per layout entry: index inside the cone or blob mesh. */
  const slots = useMemo(() => {
    let c = 0, b = 0;
    return layout.map((t) => (t.variant === 2 ? { mesh: 'blob' as const, k: b++ } : { mesh: 'cone' as const, k: c++ }));
  }, [layout]);
  const counts = useMemo(() => ({
    cone: slots.filter((s) => s.mesh === 'cone').length,
    blob: slots.filter((s) => s.mesh === 'blob').length,
  }), [slots]);
  const geos = useMemo(() => ({
    trunk: new THREE.CylinderGeometry(0.45, 0.75, 9, 5).translate(0, 4.5, 0),
    cone: new THREE.ConeGeometry(4.3, 14, 7).translate(0, 14, 0),
    blob: new THREE.IcosahedronGeometry(5, 0).scale(1, 1.15, 1).translate(0, 12.5, 0),
    stump: new THREE.CylinderGeometry(0.7, 0.95, 1.3, 6).translate(0, 0.65, 0),
    snag: new THREE.CylinderGeometry(0.25, 0.55, 7, 5).translate(0, 3.5, 0),
  }), []);
  useEffect(() => () => { Object.values(geos).forEach((g) => g.dispose()); }, [geos]);
  /** What is drawn now: 1 = standing tree, 0 = gone. */
  const shown = useRef<Uint8Array | null>(null);

  // Initial placement and colours
  useLayoutEffect(() => {
    if (!trunks.current || !cones.current || !blobs.current || !stumps.current || !snags.current) return;
    layout.forEach((t, n) => {
      const crown = slots[n].mesh === 'blob' ? blobs.current! : cones.current!;
      trunks.current!.setMatrixAt(n, placeMatrix(t));
      crown.setMatrixAt(slots[n].k, placeMatrix(t));
      stumps.current!.setMatrixAt(n, HIDDEN);
      snags.current!.setMatrixAt(n, HIDDEN);
      const h = hash01(t.cell * 7919 + 13);
      tmp.c.setHSL(0.25 + 0.08 * h, 0.42 + 0.18 * hash01(t.cell + 101), 0.16 + 0.1 * hash01(t.cell * 31 + 7));
      crown.setColorAt(slots[n].k, tmp.c);
    });
    for (const m of [trunks.current, cones.current, blobs.current, stumps.current, snags.current]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    shown.current = new Uint8Array(layout.length).fill(1);
  }, [layout, slots]);

  /** What a gone tree leaves behind: a stump (felled), a charred snag (burnt), or nothing (mine, road). */
  const remains = (n: number, cover: number) => {
    const t = layout[n];
    stumps.current!.setMatrixAt(n, cover === COVER.FELLED ? placeMatrix(t, 1) : HIDDEN);
    snags.current!.setMatrixAt(n, cover === COVER.BURNED ? placeMatrix(t, t.scale) : HIDDEN);
  };

  // Cuts: only rewrite the instances whose cell changed
  useEffect(() => {
    if (!shown.current || !trunks.current || !cones.current || !blobs.current || !stumps.current || !snags.current) return;
    let changed = false;
    layout.forEach((t, n) => {
      const standing = world.cover[t.cell] === COVER.FOREST ? 1 : 0;
      if (standing === shown.current![n]) return;
      shown.current![n] = standing;
      changed = true;
      if (!standing && falling?.has(t.cell)) return; // the fall animation hides it when it lands
      const crown = slots[n].mesh === 'blob' ? blobs.current! : cones.current!;
      trunks.current!.setMatrixAt(n, standing ? placeMatrix(t) : HIDDEN);
      crown.setMatrixAt(slots[n].k, standing ? placeMatrix(t) : HIDDEN);
      if (standing) { stumps.current!.setMatrixAt(n, HIDDEN); snags.current!.setMatrixAt(n, HIDDEN); }
      else remains(n, world.cover[t.cell]);
    });
    if (changed) for (const m of [trunks.current, cones.current, blobs.current, stumps.current, snags.current]) m.instanceMatrix.needsUpdate = true;
  }, [world, layout, slots]);

  // Chainsaw: the tree tips over around its base, then lies as a stump
  useFrame(() => {
    if (!falling?.size || !trunks.current || !cones.current || !blobs.current || !stumps.current || !snags.current) return;
    const now = performance.now();
    for (const [cell, start] of falling) {
      const n = indexOfCell.get(cell);
      if (n == null) { falling.delete(cell); continue; }
      const t = layout[n], crown = slots[n].mesh === 'blob' ? blobs.current : cones.current;
      const p = Math.min(1, (now - start) / FALL_MS);
      if (p < 1) {
        const tilt = (Math.PI / 2) * p * p; // accelerates like a real fall
        trunks.current.setMatrixAt(n, placeMatrix(t, t.scale, tilt));
        crown.setMatrixAt(slots[n].k, placeMatrix(t, t.scale, tilt));
      } else {
        trunks.current.setMatrixAt(n, HIDDEN);
        crown.setMatrixAt(slots[n].k, HIDDEN);
        remains(n, COVER.FELLED);
        falling.delete(cell);
      }
    }
    for (const m of [trunks.current, cones.current, blobs.current, stumps.current]) m.instanceMatrix.needsUpdate = true;
  });

  return (
    <group>
      <instancedMesh ref={trunks} args={[geos.trunk, undefined, Math.max(1, layout.length)]} frustumCulled={false}>
        <meshStandardMaterial color="#4a3423" roughness={1} />
      </instancedMesh>
      <instancedMesh ref={cones} args={[geos.cone, undefined, Math.max(1, counts.cone)]} frustumCulled={false}>
        <meshStandardMaterial color="#ffffff" roughness={0.9} flatShading />
      </instancedMesh>
      <instancedMesh ref={blobs} args={[geos.blob, undefined, Math.max(1, counts.blob)]} frustumCulled={false}>
        <meshStandardMaterial color="#ffffff" roughness={0.9} flatShading />
      </instancedMesh>
      <instancedMesh ref={stumps} args={[geos.stump, undefined, Math.max(1, layout.length)]} frustumCulled={false}>
        <meshStandardMaterial color="#b08a5a" roughness={1} />
      </instancedMesh>
      <instancedMesh ref={snags} args={[geos.snag, undefined, Math.max(1, layout.length)]} frustumCulled={false}>
        <meshStandardMaterial color="#1c1714" roughness={1} />
      </instancedMesh>
    </group>
  );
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
  children?: React.ReactNode;
}

export function ForestScene({ world, world0, groundUrl, layout, falling, pointer, painting, walk, onWalkExit, children }: ForestSceneProps) {
  // Lower the resolution on weaker laptops so the forest stays smooth (aim: 60 fps)
  const [dpr, setDpr] = useState(() => Math.min(1.5, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1));
  return (
    <div id="sim-scene" className="absolute inset-0">
    <Canvas camera={{ position: [0, 620, 880], fov: 50, near: 0.5, far: 9000 }} dpr={dpr} gl={{ antialias: true }}
      onCreated={({ gl, scene }) => {
        gl.toneMappingExposure = 1.2;
        // Dev builds only: lets the headless-Chrome checks inspect the scene (software WebGL renders ~2 fps)
        if ((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV) (window as unknown as { __vrSimScene?: THREE.Scene }).__vrSimScene = scene;
      }}>
      <color attach="background" args={['#a9c6dc']} />
      <fog attach="fog" args={['#a9c6dc', 1300, 3800]} />
      <Sky distance={4500} sunPosition={[0.6, 0.35, -0.7]} turbidity={5} rayleigh={1.1} mieCoefficient={0.004} />
      <hemisphereLight args={['#e6f2ff', '#2a3a20', 1.0]} />
      <directionalLight position={[700, 900, -500]} intensity={2.5} color="#fff4e0" />
      <Surroundings />
      <Ground world={world} world0={world0} groundUrl={groundUrl} pointer={pointer} />
      <TileOutline />
      <Trees layout={layout} world={world} falling={falling} />
      {children}
      <PerformanceMonitor onDecline={() => setDpr(1)} onIncline={() => setDpr(Math.min(2, window.devicePixelRatio || 1))} />
      {walk && <WalkControls onExit={onWalkExit} />}
      <OrbitControls
        makeDefault
        enabled={!walk}
        target={[0, 0, 0]}
        enableDamping
        maxPolarAngle={Math.PI * 0.46}
        minDistance={25}
        maxDistance={2600}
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
      <meshBasicMaterial color={active ? '#f87171' : '#fbbf24'} transparent opacity={0.95} depthTest={false} />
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
