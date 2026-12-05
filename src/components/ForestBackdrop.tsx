import { memo, useMemo } from 'react';
import { canopySvg, fireflies, svgDataUrl } from '../lib/canopy';
import '../styles/forest.css';

// The forest theme behind every page: leafy branches reaching in from the
// corners, glowing fireflies, and a dark scrim that keeps the reading area
// calm. Purely decorative (aria-hidden, pointer-events: none).
//   hero   – landing page, full canopy
//   app    – work screens: smaller canopy, fireflies kept to the edges
//   mobile – ranger phone app: light, cheap on low-end phones

export type ForestVariant = 'hero' | 'app' | 'mobile';

const VARIANTS: Record<ForestVariant, {
  top: string; bottom: string | null; dim: number; flies: number; bokeh: number; edgeBias: number; scrim: string;
}> = {
  hero: {
    top: 'min(46vw, 700px)', bottom: 'min(26vw, 400px)', dim: 1, flies: 34, bokeh: 7, edgeBias: 0,
    scrim: 'radial-gradient(ellipse 72% 58% at 50% 46%, rgba(7,10,8,0.66), rgba(7,10,8,0.3) 70%, transparent 100%)',
  },
  app: {
    top: 'min(30vw, 460px)', bottom: 'min(22vw, 330px)', dim: 0.78, flies: 18, bokeh: 3, edgeBias: 0.75,
    scrim: 'radial-gradient(ellipse 70% 62% at 50% 50%, rgba(7,10,8,0.72), rgba(7,10,8,0.35) 70%, transparent 100%)',
  },
  mobile: {
    top: 'min(50vw, 240px)', bottom: null, dim: 0.6, flies: 9, bokeh: 2, edgeBias: 0.5,
    scrim: 'linear-gradient(180deg, transparent 0, rgba(7,10,8,0.55) 180px, rgba(7,10,8,0.7) 100%)',
  },
};

// Built once per page load and shared by every page
let cache: { near: string; far: string; nearB: string; farB: string } | null = null;
function clusters() {
  cache ??= {
    near: svgDataUrl(canopySvg({ seed: 11, depth: 1, branches: 5, density: 9, spread: [6, 80], reach: [0.55, 0.95] })),
    far: svgDataUrl(canopySvg({ seed: 29, depth: 0.2, branches: 6, density: 10, spread: [0, 88], reach: [0.7, 1] })),
    nearB: svgDataUrl(canopySvg({ seed: 47, depth: 0.9, branches: 4, density: 8, spread: [4, 60], reach: [0.5, 0.85] })),
    farB: svgDataUrl(canopySvg({ seed: 63, depth: 0.15, branches: 5, density: 9, spread: [0, 70], reach: [0.6, 0.95] })),
  };
  return cache;
}

function Corner({ pos, size, near, far, sway, dim }: { pos: 'tl' | 'tr' | 'bl' | 'br'; size: string; near: string; far: string; sway: number; dim: number }) {
  return (
    <div className={`fx-corner ${pos}`} style={{ width: size, height: size, opacity: dim }}>
      <img src={far} alt="" className="fx-leaves far" style={{ ['--sway' as string]: `${sway}s`, width: '112%', height: '112%' }} draggable={false} />
      <img src={near} alt="" className="fx-leaves" style={{ ['--sway' as string]: `${sway * 0.85}s` }} draggable={false} />
    </div>
  );
}

export const ForestBackdrop = memo(function ForestBackdrop({ variant = 'app' }: { variant?: ForestVariant }) {
  const v = VARIANTS[variant];
  const c = clusters();
  const flies = useMemo(() => fireflies(v.flies, 7, { edgeBias: v.edgeBias, bokeh: v.bokeh }), [variant]);
  return (
    <div className="fx-forest" aria-hidden>
      <Corner pos="tl" size={v.top} near={c.near} far={c.far} sway={17} dim={v.dim} />
      <Corner pos="tr" size={v.top} near={c.nearB} far={c.far} sway={19} dim={v.dim} />
      {v.bottom && <Corner pos="bl" size={v.bottom} near={c.nearB} far={c.farB} sway={21} dim={v.dim} />}
      {v.bottom && <Corner pos="br" size={v.bottom} near={c.near} far={c.farB} sway={23} dim={v.dim} />}
      <div className="fx-scrim" style={{ background: v.scrim }} />
      {flies.map((p, i) => (
        <span key={i} className={`fx-fly${p.bokeh ? ' bokeh' : ''}`} style={{
          left: `${p.x}%`, top: `${p.y}%`, width: p.size, height: p.size,
          background: p.bokeh
            ? `radial-gradient(circle, ${p.color}66 0%, ${p.color}22 45%, transparent 70%)`
            : `radial-gradient(circle, #ffffff 0%, ${p.color} 35%, ${p.color}00 72%)`,
          boxShadow: p.bokeh ? undefined : `0 0 ${p.size * 2}px ${p.size * 0.6}px ${p.color}99, 0 0 ${p.size * 5}px ${p.size}px ${p.color}33`,
          ['--dx' as string]: `${p.dx}px`, ['--dy' as string]: `${p.dy}px`,
          ['--drift' as string]: `${p.drift}s`, ['--glow' as string]: `${p.glow}s`, ['--delay' as string]: `${p.delay}s`,
          ['--o-lo' as string]: p.bokeh ? '0.35' : '0.2', ['--o-hi' as string]: p.bokeh ? '0.8' : '1',
        }} />
      ))}
    </div>
  );
});
