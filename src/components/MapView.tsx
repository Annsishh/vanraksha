import { useEffect, useState } from 'react';
import { MapContainer, TileLayer, Circle, CircleMarker, ImageOverlay, Rectangle, Polygon, Polyline, Tooltip, Popup, Pane, useMap, useMapEvents, LayersControl } from 'react-leaflet';
import { point, type LatLngBoundsExpression, type LatLngExpression } from 'leaflet';
import { INDIA_BORDER, INDIA_BOX, INDIA_CENTER, INDIA_EXTENT, OUTSIDE_INDIA, inIndia, inIndiaBox } from '../lib/india';

/** The world with India cut out: dims everything that isn't India. */
const OUTSIDE_INDIA_MASK: [number, number][][] = [
  [[-85, -180], [-85, 180], [85, 180], [85, -180]],
  ...INDIA_BORDER.map((ring) => ring.map(([lng, lat]) => [lat, lng] as [number, number])),
];

/** The dimming only shows zoomed out: the outline is simplified to ~1 km, so up close it would
 *  cut through real Indian land at the border. */
const MASK_MAX_ZOOM = 8;

/** India only: zooming out stops once all of India is in view (maxBounds stops the dragging). */
function KeepToIndia() {
  const map = useMap();
  useEffect(() => {
    const fitIndia = () => {
      const { x, y } = map.getSize();
      if (!x || !y) return; // not laid out yet: the next resize tries again
      map.options.minZoom = 0; // getBoundsZoom never answers below the current minZoom
      map.setMinZoom(map.getBoundsZoom(INDIA_EXTENT, false, point(16, 16)));
    };
    fitIndia();
    map.on('resize', fitIndia);
    return () => { map.off('resize', fitIndia); };
  }, [map]);
  return null;
}

function IndiaMask() {
  const map = useMap();
  const [zoom, setZoom] = useState(() => map.getZoom());
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) });
  return (
    <Pane name="outside-india" style={{ zIndex: 350 }}>
      {zoom <= MASK_MAX_ZOOM && (
        <Polygon positions={OUTSIDE_INDIA_MASK} interactive={false}
          pathOptions={{ color: '#ffffff', opacity: 0.6, weight: 1.2, fillColor: '#030604', fillOpacity: 0.55 }} />
      )}
    </Pane>
  );
}

/** ~1.28 km square around a point — the tile the model analyses. */
export function aoiBounds(lat: number, lng: number, sizeKm = 1.28): LatLngBoundsExpression {
  const dLat = sizeKm / 2 / 111;
  const dLng = sizeKm / 2 / (111.32 * Math.cos((lat * Math.PI) / 180));
  return [[lat - dLat, lng - dLng], [lat + dLat, lng + dLng]];
}

export interface MapPoint {
  id: string;
  lat: number;
  lng: number;
  color: string;
  radius?: number;
  label: string;
  detail?: React.ReactNode;
  onClick?: () => void;
}

/** A coloured rectangle (region tiles, drawn regions). Bounds are [[south, west], [north, east]]. */
export interface MapRect {
  id: string;
  bounds: [[number, number], [number, number]];
  color: string;
  fillColor?: string | null;
  fillOpacity?: number;
  weight?: number;
  dashed?: boolean;
  label?: string;
  onClick?: () => void;
}

/** A polygon from lng/lat rings (legal boundaries). */
export interface MapPoly { id: string; rings: [number, number][][]; color: string; dashed?: boolean; label?: string; }
/** A picture laid over the map (e.g. a Night watch heat map). Bounds are [[south, west], [north, east]]. */
export interface MapOverlay { id: string; url: string; bounds: [[number, number], [number, number]]; opacity?: number; }

function FitBounds({ bounds }: { bounds: [[number, number], [number, number]] | null | undefined }) {
  const map = useMap();
  const key = bounds ? bounds.flat().join(',') : '';
  useEffect(() => { if (bounds) map.fitBounds(bounds, { padding: [24, 24], maxZoom: 15 }); }, [key]);
  return null;
}

function ClickHandler({ onPick, onOutside }: { onPick?: (lat: number, lng: number) => void; onOutside: () => void }) {
  useMapEvents({
    click: (e) => {
      if (!onPick) return;
      if (inIndia(e.latlng.lat, e.latlng.lng)) onPick(e.latlng.lat, e.latlng.lng);
      else onOutside();
    },
  });
  return null;
}

function FlyTo({ target, zoom }: { target: { lat: number; lng: number } | null; zoom: number }) {
  const map = useMap();
  useEffect(() => {
    // The map can't show a place outside India's box (maxBounds would bounce it straight back)
    if (target && inIndiaBox(target.lat, target.lng)) map.flyTo([target.lat, target.lng], Math.max(map.getZoom(), zoom), { duration: 0.8 });
  }, [target?.lat, target?.lng]);
  return null;
}

export function MapView({
  height = 360, selected, onPick, points = [], flyZoom = 14, initialZoom = 5, center = INDIA_CENTER, satellite = true,
  rectangles = [], polygons = [], draft, fit, crosshair, you, overlays = [],
}: {
  /** Pictures over the map, under the shapes and points. */
  overlays?: MapOverlay[];
  /** The user's device location with its accuracy radius. */
  you?: { lat: number; lng: number; accuracyM: number } | null;
  rectangles?: MapRect[];
  polygons?: MapPoly[];
  /** In-progress drawing: clicked vertices as [lat, lng]. */
  draft?: { mode: 'rect' | 'poly'; points: [number, number][] } | null;
  /** Fit the view to these bounds when they change. */
  fit?: [[number, number], [number, number]] | null;
  /** Crosshair cursor (drawing mode). */
  crosshair?: boolean;
  height?: number | string;
  selected?: { lat: number; lng: number } | null;
  onPick?: (lat: number, lng: number) => void;
  points?: MapPoint[];
  flyZoom?: number;
  initialZoom?: number;
  center?: LatLngExpression;
  satellite?: boolean;
}) {
  // When a click outside India was refused (shows a short notice)
  const [refusedAt, setRefusedAt] = useState(0);
  useEffect(() => {
    if (!refusedAt) return;
    const t = setTimeout(() => setRefusedAt(0), 2500);
    return () => clearTimeout(t);
  }, [refusedAt]);

  return (
    <div className={`relative rounded-xl overflow-hidden border border-white/10 ${crosshair ? '[&_.leaflet-container]:cursor-crosshair' : ''}`} style={{ height }}>
      <MapContainer center={center} zoom={initialZoom} className="h-full w-full" scrollWheelZoom maxBounds={INDIA_BOX} maxBoundsViscosity={1}>
        <KeepToIndia />
        <IndiaMask />
        <LayersControl position="topright">
          <LayersControl.BaseLayer checked={satellite} name="Satellite">
            <TileLayer
              attribution="Imagery © Esri, Maxar, Earthstar Geographics"
              url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
              maxZoom={18}
            />
          </LayersControl.BaseLayer>
          <LayersControl.BaseLayer checked={!satellite} name="Map">
            <TileLayer
              attribution="© OpenStreetMap contributors"
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              maxZoom={19}
            />
          </LayersControl.BaseLayer>
        </LayersControl>
        <ClickHandler onPick={onPick} onOutside={() => setRefusedAt(Date.now())} />
        <FlyTo target={selected ?? null} zoom={flyZoom} />
        <FitBounds bounds={fit} />
        {you && (
          <>
            <Circle center={[you.lat, you.lng]} radius={you.accuracyM} pathOptions={{ color: '#338ced', weight: 1, fillColor: '#338ced', fillOpacity: 0.12 }} />
            <CircleMarker center={[you.lat, you.lng]} radius={6} pathOptions={{ color: '#ffffff', weight: 2, fillColor: '#338ced', fillOpacity: 1 }}>
              <Tooltip direction="top" offset={[0, -6]}>You are here (±{Math.round(you.accuracyM)} m)</Tooltip>
            </CircleMarker>
          </>
        )}
        {overlays.map((o) => <ImageOverlay key={o.id} url={o.url} bounds={o.bounds} opacity={o.opacity ?? 0.85} />)}
        {polygons.map((p) => (
          <Polygon key={p.id} positions={p.rings.map((r) => r.map(([lng, lat]) => [lat, lng] as [number, number]))}
            pathOptions={{ color: p.color, weight: 2, fillOpacity: 0.08, dashArray: p.dashed ? '6 5' : undefined }}>
            {p.label && <Tooltip sticky>{p.label}</Tooltip>}
          </Polygon>
        ))}
        {rectangles.map((r) => (
          <Rectangle key={r.id} bounds={r.bounds}
            pathOptions={{ color: r.color, weight: r.weight ?? 1, fillColor: r.fillColor ?? r.color, fillOpacity: r.fillColor === null ? 0 : r.fillOpacity ?? 0.5, dashArray: r.dashed ? '4 4' : undefined }}
            eventHandlers={r.onClick ? { click: r.onClick } : undefined}>
            {r.label && <Tooltip sticky>{r.label}</Tooltip>}
          </Rectangle>
        ))}
        {draft?.points.map((p, i) => (
          <CircleMarker key={`d${i}`} center={p} radius={5} pathOptions={{ color: '#ffffff', weight: 2, fillColor: '#34d399', fillOpacity: 1 }} />
        ))}
        {draft?.mode === 'poly' && draft.points.length > 1 && (
          <Polyline positions={draft.points} pathOptions={{ color: '#34d399', weight: 2, dashArray: '6 5' }} />
        )}
        {draft?.mode === 'rect' && draft.points.length === 2 && (
          <Rectangle bounds={draft.points as [[number, number], [number, number]]} pathOptions={{ color: '#34d399', weight: 2, fillOpacity: 0.1 }} />
        )}
        {selected && (
          <Rectangle bounds={aoiBounds(selected.lat, selected.lng)} pathOptions={{ color: '#34d399', weight: 2, fillOpacity: 0.08 }} />
        )}
        {points.map((p) => (
          <CircleMarker
            key={p.id}
            center={[p.lat, p.lng]}
            radius={p.radius ?? 8}
            pathOptions={{ color: '#0b0f0c', weight: 2, fillColor: p.color, fillOpacity: 0.9 }}
            eventHandlers={p.onClick ? { click: p.onClick } : undefined}
          >
            <Tooltip direction="top" offset={[0, -6]}>{p.label}</Tooltip>
            {p.detail && <Popup>{p.detail}</Popup>}
          </CircleMarker>
        ))}
      </MapContainer>
      <div role="status" aria-live="polite" className="pointer-events-none absolute inset-x-0 top-3 z-[1100] flex justify-center px-14">
        {refusedAt > 0 && <span className="rounded-lg bg-black/85 px-3 py-1.5 text-center text-xs text-white shadow-lg">{OUTSIDE_INDIA}</span>}
      </div>
    </div>
  );
}
