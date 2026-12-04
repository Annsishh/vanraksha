import {
  ArrowRight, Satellite, ScanSearch, Layers, BellRing, Axe, Pickaxe, Factory, Flame, Droplets, Sprout,
  Landmark, ShieldCheck, Map as MapIcon, Camera, FileText, Mountain, Database, Radio, Server, Send, Clock,
  Timer, Radar, Grid3x3, Gavel,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Logo } from './Logo';
import { CLASS_META, DRIVER_META, PRIORITY_META, fmtHa, fmtTonnes, timeAgo } from '../lib/format';
import { api, type LiveStats } from '../lib/api';
import { useLiveEvent } from '../lib/live';
import { CountUp } from '../components/ui';
import type { DriverType } from '../../backend/analysis/drivers';
import { ForestBackdrop } from '../components/ForestBackdrop';
import { TILE_KM, tilePreview } from '../lib/region';

const STEPS = [
  { icon: MapIcon, title: 'Drop a pin', text: 'Pick any forest in India on the map, or type coordinates. It joins your watchlist and is rescanned automatically.' },
  { icon: Satellite, title: 'Pull a year of imagery', text: 'Sentinel-2 from now, 30, 60 and 365 days ago plus the two newest passes, and Sentinel-1 radar that sees through cloud.' },
  { icon: ScanSearch, title: 'Find what changed', text: 'A YOLOv11 model outlines cleared land; spectral change analysis says what the forest turned into.' },
  { icon: BellRing, title: 'Alert the right people', text: 'Confirmed loss is ranked by severity and sent to rangers on Telegram, WhatsApp or SMS — once, not five times.' },
];

const DETECTS = [
  { icon: Axe, title: 'Logging & clearing', color: CLASS_META.vegetation_loss.color, text: 'Canopy removed or thinned, cross-checked between the YOLO model and spectral change.' },
  { icon: Pickaxe, title: 'Mining & quarrying', color: CLASS_META.bare_soil.color, text: 'Forest turning to bare soil, rock or dark ore spoil — confirmed against mapped mines and ISRO land use.' },
  { icon: Factory, title: 'Industrialisation', color: CLASS_META.built_up.color, text: 'New roofs, concrete, roads and industrial sites spreading into forest land.' },
  { icon: Flame, title: 'Forest fires', color: CLASS_META.burned.color, text: 'Burn scars from the imagery plus live NASA FIRMS hotspots within 10 km.' },
  { icon: Droplets, title: 'Flooding & reservoirs', color: CLASS_META.water.color, text: 'Land that became open water — floods, new dams or flooded mine pits.' },
  { icon: Sprout, title: 'Regrowth', color: CLASS_META.regrowth.color, text: 'Recovery is tracked too, so restoration shows up as well as damage.' },
];

const FAST = [
  { icon: Timer, title: 'Two-day clearing, caught next pass', text: 'Each scan also compares the two newest clear Sentinel-2 passes, typically 5–15 days apart. A 0.3 ha gap is enough to raise a High alert while the crew may still be there.' },
  { icon: Radar, title: 'Radar through monsoon cloud', text: 'Sentinel-1 radar sees through cloud and at night. When canopy is cut, its backscatter drops by 3 dB or more. When optical images are cloudy, radar raises the alert on its own.' },
  { icon: Grid3x3, title: 'Whole regions, not just pins', text: 'Draw a rectangle of up to ~100 km². It is split into tiles that Kafka fans out to parallel workers. Tiles with real loss are promoted to a full scan automatically.' },
  { icon: Gavel, title: 'Legal, or likely illegal?', text: 'Every changed pixel is checked against protected areas, reserved forest, mining leases and approved diversions. Clearing 300 m outside a lease is flagged; clearing inside one is not.' },
];

const INDIA = [
  { icon: Landmark, title: 'ISRO Bhuvan baseline', text: 'Every scan checks ISRO-NRSC 1:50K land use (mapped from Resourcesat imagery) to confirm the land was forest — and to spot mapped mining or built-up classes.' },
  { icon: ShieldCheck, title: 'Protected-area escalation', text: 'National parks, tiger reserves, wildlife sanctuaries and reserve forests from the World Database on Protected Areas. Any loss inside one is Critical.' },
  { icon: Mountain, title: 'Flood & landslide exposure', text: 'Slope, recent and forecast rain, and settlements downhill — the reason clearing on Western Ghats and Himalayan slopes is so dangerous.' },
  { icon: FileText, title: 'Evidence for officials', text: 'One-click PDF with coordinates, before/after imagery, the change map, causes, protection status and data sources.' },
  { icon: Camera, title: 'Citizen reports', text: 'Villagers upload geotagged photos; reports near a watched area are attached to it for verification.' },
  { icon: MapIcon, title: 'State-wise dashboard', text: 'Watched areas, alerts, hectares lost and CO₂ released, rolled up by state.' },
];

const SOURCES = [
  'Sentinel-2 L2A · ESA Copernicus', 'Sentinel-1 RTC radar · ESA Copernicus', 'ISRO Bhuvan · NRSC', 'Roboflow YOLOv11', 'NASA FIRMS VIIRS',
  'World Database on Protected Areas', 'OpenStreetMap', 'Open-Meteo · Copernicus DEM',
];

export function Landing({ navigate }: { navigate: (hash: string) => void }) {
  const launch = () => navigate('#/app/scan');
  const [stats, setStats] = useState<LiveStats | null>(null);
  const load = () => api.stats().then(setStats).catch(() => {});
  useEffect(() => { load(); }, []);
  useLiveEvent(['scan', 'alert', 'watch', 'verification'], () => { load(); });
  return (
    <div className="on-forest min-h-screen text-white overflow-x-clip">
      <div className="app-bg" aria-hidden><ForestBackdrop variant="hero" /></div>
      {/* Nav */}
      <header className="sticky top-0 z-50 border-b border-white/5 bg-[#0b0f0c]/85 backdrop-blur">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <Logo />
          <nav className="hidden md:flex items-center gap-7 text-sm text-white/60">
            <a href="#how" className="hover:text-white">How it works</a>
            <a href="#detects" className="hover:text-white">What it detects</a>
            <a href="#india" className="hover:text-white">Built for India</a>
            <a href="#stack" className="hover:text-white">Under the hood</a>
          </nav>
          <button onClick={launch} className="btn-primary">Launch app <ArrowRight size={15} /></button>
        </div>
      </header>

      {/* Hero */}
      <section className="relative overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(16,185,129,0.18),transparent_60%)]" />
        <div className="relative max-w-6xl mx-auto px-6 pt-20 pb-16 grid lg:grid-cols-2 gap-12 items-center">
          <div className="space-y-6">
            <span className="inline-flex items-center gap-2 rounded-full border border-emerald-400/30 bg-[#0b1a12]/90 backdrop-blur-sm px-3 py-1 text-xs text-emerald-300">
              <Radio size={12} /> Satellite forest watch for India
            </span>
            <h1 className="text-4xl md:text-6xl font-bold tracking-tight leading-[1.05]">
              Catch forest loss <span className="text-emerald-400">while it's happening</span>, not after it's gone.
            </h1>
            <p className="text-lg text-white/65 max-w-xl">
              Drop a pin on any forest. VanRakshak compares a year of satellite imagery, works out whether trees are being
              logged, mined, built over or burned, and alerts the rangers who can stop it.
            </p>
            <div className="flex flex-wrap gap-3">
              <button onClick={launch} className="btn-primary px-5 py-3 text-base">Start monitoring <ArrowRight size={16} /></button>
              <a href="#how" className="btn-secondary px-5 py-3 text-base">See how it works</a>
            </div>
            <p className="text-xs text-white/40">Free to use · no sign-up · open data sources</p>
          </div>
          <HeroVisual stats={stats} onOpen={(id) => navigate(`#/app/area/${id}`)} onLaunch={launch} />
        </div>
      </section>

      {/* Live numbers — straight from Redis, refreshed as scans and alerts happen */}
      <section className="border-y border-white/5 bg-[#070a08]/75 backdrop-blur-[3px]">
        <div className="max-w-6xl mx-auto px-6 py-8 grid grid-cols-2 md:grid-cols-5 gap-6 text-center">
          {[
            [stats ? <CountUp value={stats.watched} /> : '—', 'forest areas under watch'],
            [stats ? <CountUp value={stats.scans24h} /> : '—', 'scans in the last 24 h'],
            [stats?.medianScanSec != null ? `${stats.medianScanSec} s` : '—', 'median scan time'],
            [stats ? <CountUp value={stats.lostHa} format={(v) => fmtHa(v / 100)} /> : '—', 'new forest loss tracked'],
            [stats?.precision != null ? `${Math.round(stats.precision * 100)}%` : '—', stats?.verified ? `precision · ${stats.verified} field checks` : 'field-verified precision'],
          ].map(([v, l], i) => (
            <div key={i}><div className="text-3xl font-bold text-emerald-400 tabular-nums">{v}</div><div className="text-xs text-white/50 mt-1">{l}</div></div>
          ))}
        </div>
        <p className="text-center text-[10px] text-white/30 pb-3 flex items-center justify-center gap-1.5">
          <span className="w-1.5 h-1.5 rounded-full live-dot text-emerald-400 bg-emerald-400" /> live from the running system
        </p>
      </section>

      {/* Problem */}
      <section className="forest-veil max-w-6xl mx-auto px-6 py-20 grid md:grid-cols-2 gap-12">
        <div>
          <h2 className="section-title">The monitoring gap</h2>
          <p className="text-white/80 mt-4 leading-relaxed">
            Illegal logging, mining and encroachment happen in remote, hard-to-patrol terrain — the Western Ghats, the
            Northeast, central India's mineral belt, the Himalayan foothills. Manual review of satellite imagery runs weeks
            or months behind the cutting, monsoon clouds hide the ground, and alerts rarely reach the field staff who can act.
          </p>
          <p className="text-white/80 mt-4 leading-relaxed">
            On steep slopes the cost goes beyond trees: cleared hillsides shed rain faster and hold less soil, making floods
            and landslides worse for the villages below.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3">
          {[
            [Clock, 'Too slow', 'Violations are found after the forest is already gone.'],
            [Layers, 'Too vague', '"Forest loss" alone doesn\'t tell an officer whether to send a mining inspector or a fire crew.'],
            [BellRing, 'Too noisy', 'Duplicate and false alerts train people to ignore them.'],
          ].map(([Icon, t, d]: any) => (
            <div key={t} className="flex gap-4 rounded-xl border border-white/10 bg-[#0b100c]/80 backdrop-blur-sm p-4">
              <Icon className="text-red-300 shrink-0 mt-0.5" size={20} />
              <div><div className="font-semibold">{t}</div><div className="text-sm text-white/60">{d}</div></div>
            </div>
          ))}
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="bg-[#070a08]/75 backdrop-blur-[3px] border-y border-white/5">
        <div className="max-w-6xl mx-auto px-6 py-20">
          <h2 className="section-title text-center">How it works</h2>
          <div className="grid md:grid-cols-4 gap-4 mt-12">
            {STEPS.map(({ icon: Icon, title, text }, i) => (
              <div key={title} className="rounded-2xl border border-white/10 bg-[#0b0f0c]/90 backdrop-blur-sm p-5 relative">
                <div className="text-[11px] font-mono text-emerald-400/70">0{i + 1}</div>
                <Icon className="text-emerald-400 mt-3" size={26} />
                <h3 className="font-semibold mt-3">{title}</h3>
                <p className="text-sm text-white/60 mt-2">{text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Detects */}
      <section id="detects" className="forest-veil max-w-6xl mx-auto px-6 py-20">
        <h2 className="section-title">Not just "forest lost" — <span className="text-emerald-400">why</span> it was lost</h2>
        <p className="text-white/75 mt-3 max-w-3xl">
          The YOLO model finds cleared patches. Spectral indices (NDVI, NBR, MNDWI, NDBI, BSI) on the same pixels a year apart say what replaced the
          forest, and map data confirms the cause. Every label comes with its evidence.
        </p>
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-10">
          {DETECTS.map(({ icon: Icon, title, text, color }) => (
            <div key={title} className="rounded-2xl border border-white/10 bg-[#0b100c]/80 backdrop-blur-sm p-5">
              <span className="w-10 h-10 rounded-lg flex items-center justify-center" style={{ background: `${color}22`, color }}><Icon size={20} /></span>
              <h3 className="font-semibold mt-4">{title}</h3>
              <p className="text-sm text-white/60 mt-1.5">{text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Catch it early */}
      <section id="early" className="forest-veil max-w-6xl mx-auto px-6 pb-20">
        <h2 className="section-title">Catch it <span className="text-emerald-400">while it's happening</span></h2>
        <p className="text-white/75 mt-3 max-w-3xl">
          Illegal logging is fast and small: a crew can clear a hectare in two days and leave. Comparing with last year alone is too slow and
          too coarse, so VanRakshak also watches the newest passes, uses radar under cloud, and checks whether the land was allowed to be cleared.
        </p>
        <div className="grid sm:grid-cols-2 gap-4 mt-10">
          {FAST.map(({ icon: Icon, title, text }) => (
            <div key={title} className="rounded-2xl border border-emerald-400/20 bg-[#0c150f]/85 backdrop-blur-sm p-5 flex gap-4">
              <span className="w-10 h-10 shrink-0 rounded-lg flex items-center justify-center bg-emerald-500/15 text-emerald-300"><Icon size={20} /></span>
              <div><h3 className="font-semibold">{title}</h3><p className="text-sm text-white/60 mt-1.5">{text}</p></div>
            </div>
          ))}
        </div>
      </section>

      {/* India */}
      <section id="india" className="bg-[#070a08]/75 backdrop-blur-[3px] border-y border-white/5">
        <div className="max-w-6xl mx-auto px-6 py-20">
          <h2 className="section-title">Built for India's forests</h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-10">
            {INDIA.map(({ icon: Icon, title, text }) => (
              <div key={title} className="flex gap-4">
                <Icon className="text-emerald-400 shrink-0 mt-1" size={22} />
                <div><h3 className="font-semibold">{title}</h3><p className="text-sm text-white/60 mt-1">{text}</p></div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Architecture */}
      <section id="stack" className="forest-veil max-w-6xl mx-auto px-6 py-20">
        <h2 className="section-title">Under the hood</h2>
        <p className="text-white/75 mt-3 max-w-3xl">A streaming pipeline that handles one area or thousands without the browser waiting on satellites.</p>
        <Architecture />
        <div className="grid md:grid-cols-3 gap-4 mt-8 text-sm">
          <div className="rounded-xl border border-white/10 p-4"><b className="text-emerald-300">Kafka</b><p className="text-white/60 mt-1">Monitoring requests, region tiles (fanned out over 4 partitions), alert and fire events flow through topics, so API, workers and the notifier scale independently.</p></div>
          <div className="rounded-xl border border-white/10 p-4"><b className="text-emerald-300">Redis</b><p className="text-white/60 mt-1">The live watchlist, each area's last measured loss (for the &gt; 5% growth threshold) and alert de-duplication — one clearing, one alert.</p></div>
          <div className="rounded-xl border border-white/10 p-4"><b className="text-emerald-300">Guardrails</b><p className="text-white/60 mt-1">A YOLO detection must agree with spectral change before it raises the priority. Cloudy pixels are never scored.</p></div>
        </div>
      </section>

      {/* Sources + honesty */}
      <section className="bg-[#070a08]/75 backdrop-blur-[3px] border-y border-white/5">
        <div className="max-w-6xl mx-auto px-6 py-16 grid md:grid-cols-2 gap-12">
          <div>
            <h3 className="font-semibold flex items-center gap-2"><Database size={18} className="text-emerald-400" /> Open data, cited on every report</h3>
            <div className="flex flex-wrap gap-2 mt-4">
              {SOURCES.map((s) => <span key={s} className="rounded-full border border-white/10 px-3 py-1 text-xs text-white/70">{s}</span>)}
            </div>
          </div>
          <div>
            <h3 className="font-semibold">What it is — and isn't</h3>
            <ul className="mt-3 space-y-2 text-sm text-white/60 list-disc pl-5">
              <li>A screening tool that points officers to the right place fast. Findings should be verified on the ground.</li>
              <li>Optical imagery can't see through monsoon cloud; cloudy windows are reported as such, never scored as "no change". Radar fills the gap, with lower confidence.</li>
              <li>Each scan covers a 1.28 km tile, the scale the detection model works best at; region scans cover up to 64 tiles.</li>
              <li>"Likely illegal" is only as good as the boundaries on file: it is a lead for officers, not a legal finding.</li>
              <li>Carbon and flood-risk figures are clearly marked estimates.</li>
            </ul>
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="forest-veil max-w-6xl mx-auto px-6 py-20 text-center">
        <h2 className="text-3xl md:text-4xl font-bold tracking-tight">Put a forest on watch in under a minute.</h2>
        <p className="text-white/60 mt-3">Start from today's live forest-fire hotspots, or click any forest in India.</p>
        <button onClick={launch} className="btn-primary px-6 py-3 text-base mt-8">Launch VanRakshak <ArrowRight size={16} /></button>
      </section>

      <footer className="border-t border-white/5">
        <div className="max-w-6xl mx-auto px-6 py-8 flex flex-col md:flex-row gap-4 justify-between text-xs text-white/40">
          <Logo small />
          <span>Contains modified Copernicus Sentinel data · ISRO Bhuvan · © OpenStreetMap contributors · NASA FIRMS · UNEP-WCMC WDPA</span>
        </div>
      </footer>
    </div>
  );
}

/** The real highest-priority watched area right now (no illustration, no made-up numbers). */
function HeroVisual({ stats, onOpen, onLaunch }: { stats: LiveStats | null; onOpen: (id: string) => void; onLaunch: () => void }) {
  const f = stats?.featured;
  if (!f) {
    return (
      <div className="relative glass p-6 text-center space-y-3">
        <Satellite className="mx-auto text-emerald-400" size={36} />
        <div className="text-lg font-semibold">{stats ? 'No area on watch yet' : 'Connecting to the live system…'}</div>
        <p className="text-sm text-white/55">Drop a pin on any forest in India. The first scan takes seconds; from then on it is re-checked every pass.</p>
        <button onClick={onLaunch} className="btn-primary">Start the first scan <ArrowRight size={14} /></button>
      </div>
    );
  }
  const p = PRIORITY_META[f.priority as keyof typeof PRIORITY_META] ?? PRIORITY_META.pending;
  const view = tilePreview(f.coords, f.tileKm ?? TILE_KM);
  const km = view.tileKm.toFixed(2).replace(/0$/, '');
  return (
    <div className="relative glass p-4 shadow-2xl shadow-emerald-900/20">
      <div className="flex items-center justify-between text-xs text-white/60 mb-3">
        <span className="font-semibold text-white/85">{f.name}{f.state ? ` · ${f.state}` : ''}</span>
        <span className="rounded-full px-2 py-0.5 text-[10px] font-semibold" style={{ color: p.color, background: `${p.color}22`, border: `1px solid ${p.color}80` }}>● {p.label.toUpperCase()}</span>
      </div>
      <button onClick={() => onOpen(f.aoi_id)} className="block w-full rounded-lg overflow-hidden border border-white/10 aspect-[4/3] relative group">
        <img alt={`Satellite view of ${f.name}`} className="w-full h-full object-cover opacity-90 group-hover:opacity-100 transition-opacity"
          src={`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export?bbox=${view.bbox.join(',')}&bboxSR=4326&imageSR=3857&size=640,480&format=jpg&f=image`} />
        {/* The exact tile VanRakshak scans, sized from the server's tile size */}
        <span className="absolute inset-0 m-auto border-2 border-emerald-400/80 rounded-sm" aria-hidden
          style={{ width: `${(view.box.width * 100).toFixed(2)}%`, height: `${(view.box.height * 100).toFixed(2)}%` }}>
          <span className="absolute -top-[22px] left-0 whitespace-nowrap rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200">
            Scanned tile · {km} × {km} km · {Math.round(view.hectares)} ha
          </span>
        </span>
        <span className="absolute bottom-2 left-2 text-[10px] font-mono bg-black/60 rounded px-1.5 py-0.5">{f.coords.lat.toFixed(4)}°N, {f.coords.lng.toFixed(4)}°E</span>
      </button>
      <div className="mt-3 space-y-1.5 text-xs">
        <div className="flex items-center gap-2"><Axe size={13} className="text-[#d28e05]" /><span className="text-white/85">New forest loss · {fmtHa(f.lostHa / 100)}</span></div>
        {f.drivers.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap"><Pickaxe size={13} className="text-[#e76624]" />
            {f.drivers.map((d) => <span key={d} className="text-white/75">{DRIVER_META[d as DriverType]?.label ?? d}</span>)}
          </div>
        )}
        {f.confidence != null && <div className="flex items-center gap-2"><ShieldCheck size={13} className="text-emerald-400" /><span className="text-white/80">Evidence score {f.confidence}/100{f.confirmation ? ` · ${f.confirmation}` : ''}</span></div>}
      </div>
      <p className="mt-3 text-[10px] text-white/35">Live: the highest-priority area on the watchlist · scanned {timeAgo(f.scannedAt)} · {stats ? `${fmtTonnes(stats.co2Tonnes)} CO₂ tracked overall` : ''}</p>
    </div>
  );
}

function Architecture() {
  const Box = ({ icon: Icon, title, sub, accent }: any) => (
    <div className={`rounded-xl border px-3 py-3 text-center ${accent ? 'border-emerald-400/40 bg-emerald-400/5' : 'border-white/10 bg-[#0b100c]/80 backdrop-blur-sm'}`}>
      <Icon size={18} className="mx-auto text-emerald-400" />
      <div className="text-sm font-semibold mt-1.5">{title}</div>
      <div className="text-[11px] text-white/50">{sub}</div>
    </div>
  );
  const Arrow = () => <div className="hidden md:flex items-center justify-center text-white/30">→</div>;
  return (
    <div className="mt-10 space-y-3">
      <div className="grid md:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] gap-3 items-stretch">
        <Box icon={MapIcon} title="Web app" sub="React · Leaflet" />
        <Arrow />
        <Box icon={Server} title="API" sub="Express · writes watchlist to Redis" />
        <Arrow />
        <Box icon={Radio} title="Kafka" sub="area-monitoring-requests" accent />
        <Arrow />
        <Box icon={ScanSearch} title="Scan worker" sub="Sentinel-2 · YOLO · spectral · context" />
      </div>
      <div className="grid md:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] gap-3 items-stretch">
        <Box icon={Send} title="Telegram · WhatsApp · SMS" sub="rangers & officials" />
        <div className="hidden md:flex items-center justify-center text-white/30">←</div>
        <Box icon={BellRing} title="Notifier" sub="dedup with Redis SET NX" />
        <div className="hidden md:flex items-center justify-center text-white/30">←</div>
        <Box icon={Radio} title="Kafka" sub="deforestation-events · fire-events" accent />
        <div className="hidden md:flex items-center justify-center text-white/30">←</div>
        <Box icon={Database} title="Redis" sub="scan history · loss threshold" accent />
      </div>
      <p className="text-[11px] text-white/40 text-center">A scheduler requeues every watched area daily and sweeps NASA FIRMS hourly for fires.</p>
    </div>
  );
}
