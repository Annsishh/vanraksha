import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Canvas, type ThreeEvent } from '@react-three/fiber';
import { OrbitControls, Sky } from '@react-three/drei';
import * as THREE from 'three';
import { COVER, GRID, type World } from '../../backend/sim/model';
import { HALF_M, groundPixels, hash01, heightAt, type TreeSpot } from './geometry';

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
const tmp = { m: new THREE.Matrix4(), q: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(), up: new THREE.Vector3(0, 1, 0), c: new THREE.Color() };

function placeMatrix(t: TreeSpot, scale = t.scale): THREE.Matrix4 {
  tmp.q.setFromAxisAngle(tmp.up, t.rotation);
  return tmp.m.compose(tmp.p.set(t.x, t.y, t.z), tmp.q, tmp.s.setScalar(scale));
}

function Ground({ world, pointer }: { world: World; pointer?: GroundPointer }) {
  const geometry = useMemo(() => {
    const g = new THREE.PlaneGeometry(HALF_M * 2, HALF_M * 2, GRID, GRID);
    g.rotateX(-Math.PI / 2); // XY plane → XZ ground; UV v = 1 is north (z = −640), like texture row 0
    const pos = g.attributes.position;
    for (let k = 0; k < pos.count; k++) pos.setY(k, heightAt(pos.getX(k), pos.getZ(k)));
    g.computeVertexNormals();
    return g;
  }, []);
  const { canvas, texture } = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = GRID; canvas.height = GRID;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    return { canvas, texture };
  }, []);
  useEffect(() => {
    canvas.getContext('2d')!.putImageData(new ImageData(groundPixels(world), GRID, GRID), 0, 0);
    texture.needsUpdate = true;
  }, [world, canvas, texture]);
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

function Trees({ layout, world }: { layout: TreeSpot[]; world: World }) {
  const trunks = useRef<THREE.InstancedMesh>(null);
  const cones = useRef<THREE.InstancedMesh>(null);
  const blobs = useRef<THREE.InstancedMesh>(null);
  const stumps = useRef<THREE.InstancedMesh>(null);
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
  }), []);
  useEffect(() => () => { Object.values(geos).forEach((g) => g.dispose()); }, [geos]);
  /** What is drawn now: 1 = standing tree, 0 = gone. */
  const shown = useRef<Uint8Array | null>(null);

  // Initial placement and colours
  useLayoutEffect(() => {
    if (!trunks.current || !cones.current || !blobs.current || !stumps.current) return;
    layout.forEach((t, n) => {
      const crown = slots[n].mesh === 'blob' ? blobs.current! : cones.current!;
      trunks.current!.setMatrixAt(n, placeMatrix(t));
      crown.setMatrixAt(slots[n].k, placeMatrix(t));
      stumps.current!.setMatrixAt(n, HIDDEN);
      const h = hash01(t.cell * 7919 + 13);
      tmp.c.setHSL(0.25 + 0.08 * h, 0.42 + 0.18 * hash01(t.cell + 101), 0.16 + 0.1 * hash01(t.cell * 31 + 7));
      crown.setColorAt(slots[n].k, tmp.c);
    });
    for (const m of [trunks.current, cones.current, blobs.current, stumps.current]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    shown.current = new Uint8Array(layout.length).fill(1);
  }, [layout, slots]);

  // Cuts: only rewrite the instances whose cell changed
  useEffect(() => {
    if (!shown.current || !trunks.current || !cones.current || !blobs.current || !stumps.current) return;
    let changed = false;
    layout.forEach((t, n) => {
      const standing = world.cover[t.cell] === COVER.FOREST ? 1 : 0;
      if (standing === shown.current![n]) return;
      shown.current![n] = standing;
      changed = true;
      const crown = slots[n].mesh === 'blob' ? blobs.current! : cones.current!;
      trunks.current!.setMatrixAt(n, standing ? placeMatrix(t) : HIDDEN);
      crown.setMatrixAt(slots[n].k, standing ? placeMatrix(t) : HIDDEN);
      // Felled trees leave a stump; fire, mining and roads leave nothing
      stumps.current!.setMatrixAt(n, !standing && world.cover[t.cell] === COVER.FELLED ? placeMatrix(t, 1) : HIDDEN);
    });
    if (changed) for (const m of [trunks.current, cones.current, blobs.current, stumps.current]) m.instanceMatrix.needsUpdate = true;
  }, [world, layout, slots]);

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
    </group>
  );
}

export interface ForestSceneProps {
  world: World;
  layout: TreeSpot[];
  pointer?: GroundPointer;
  /** Disable camera rotation with the left button (a painting tool is active). */
  painting?: boolean;
  children?: React.ReactNode;
}

export function ForestScene({ world, layout, pointer, painting, children }: ForestSceneProps) {
  return (
    <Canvas camera={{ position: [0, 620, 880], fov: 50, near: 2, far: 9000 }} dpr={[1, 2]} gl={{ antialias: true }}
      onCreated={({ gl }) => { gl.toneMappingExposure = 1.2; }}>
      <color attach="background" args={['#a9c6dc']} />
      <fog attach="fog" args={['#a9c6dc', 1300, 3800]} />
      <Sky distance={4500} sunPosition={[0.6, 0.35, -0.7]} turbidity={5} rayleigh={1.1} mieCoefficient={0.004} />
      <hemisphereLight args={['#e6f2ff', '#2a3a20', 1.0]} />
      <directionalLight position={[700, 900, -500]} intensity={2.5} color="#fff4e0" />
      <Surroundings />
      <Ground world={world} pointer={pointer} />
      <TileOutline />
      <Trees layout={layout} world={world} />
      {children}
      <OrbitControls
        makeDefault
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
