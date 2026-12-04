import { jsPDF } from 'jspdf';
import type { AreaRecord } from './api';
import { BOUNDARY_GROUP, CLASS_META, CLASS_ORDER, PRIORITY_META, VERDICT_META, fmtCoords, fmtHa, fmtPct, fmtTonnes, mapsLink } from './format';

/**
 * jsPDF's built-in fonts only cover WinAnsi: "≥", "→", "≈", "₂" etc. render as
 * garbage (CLAUDE.md error log). Every dynamic string goes through this.
 */
export function pdfSafe(t: string): string {
  return t.replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/→/g, '->').replace(/←/g, '<-').replace(/≈/g, '~')
    .replace(/₂/g, '2').replace(/²/g, '2').replace(/×/g, 'x').replace(/[^\x00-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026]/g, '');
}

/** One-click evidence report for forest officials: location, timeline, imagery, causes, sources. */
export function buildReportPdf(r: AreaRecord, generatedAt = new Date()): jsPDF {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const W = 210, M = 14;
  let y = 16;

  const ensure = (h: number) => { if (y + h > 282) { doc.addPage(); y = 16; } };
  const heading = (t: string) => {
    ensure(12);
    y += 3;
    doc.setFont('helvetica', 'bold').setFontSize(12).setTextColor(20, 20, 20).text(t, M, y);
    y += 2;
    doc.setDrawColor(200).line(M, y, W - M, y);
    y += 5;
  };
  const para = (t: string, size = 9.5, color = 50) => {
    doc.setFont('helvetica', 'normal').setFontSize(size).setTextColor(color);
    const lines = doc.splitTextToSize(pdfSafe(t), W - 2 * M);
    ensure(lines.length * 4.4);
    doc.text(lines, M, y);
    y += lines.length * 4.4 + 1;
  };
  const row = (k: string, v: string) => {
    ensure(5.5);
    doc.setFont('helvetica', 'bold').setFontSize(9.5).setTextColor(60).text(pdfSafe(k), M, y);
    doc.setFont('helvetica', 'normal').setTextColor(30);
    const lines = doc.splitTextToSize(pdfSafe(v), W - 2 * M - 48);
    doc.text(lines, M + 48, y);
    y += Math.max(1, lines.length) * 4.4 + 1;
  };

  // Title band
  doc.setFillColor(11, 15, 12).rect(0, 0, W, 30, 'F');
  doc.setTextColor(52, 211, 153).setFont('helvetica', 'bold').setFontSize(18).text('CanopyWatch', M, 13);
  doc.setTextColor(230).setFontSize(10).setFont('helvetica', 'normal')
    .text('Forest change evidence report', M, 20)
    .text(`Generated ${generatedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC`, M, 25);
  const pm = PRIORITY_META[r.priority ?? 'pending'];
  doc.setTextColor(255).setFont('helvetica', 'bold').setFontSize(12).text(`Priority: ${pm.label.toUpperCase()}`, W - M, 15, { align: 'right' });
  y = 40;

  heading('Location');
  row('Name', r.name ?? r.aoi_id);
  row('Coordinates', `${fmtCoords(r.coords)}  (${r.extentKm?.width ?? 1.28} km tile)`);
  if (r.coords) row('Map link', mapsLink(r.coords));
  row('State', r.isro?.state ?? 'Unknown');
  if (r.isro?.classes.length) row('ISRO land use', r.isro.classes.map((c) => `${c.level1}${c.level2 ? ` / ${c.level2}` : ''}`).join('; '));
  if (r.protectedAreas?.length) row('Protected areas', r.protectedAreas.map((p) => `${p.name} — ${p.kind}${p.status ? ` (${p.status})` : ''}`).join('; '));

  if (r.legal) {
    heading('Legal check');
    row('Verdict', `${VERDICT_META[r.legal.verdict].label} — ${r.legal.headline}`);
    if (r.legal.verdict !== 'no_loss') {
      row('Inside restricted zones', fmtHa(r.legal.insideRestrictedSqKm, 2));
      row('Beyond a lease (300 m)', fmtHa(r.legal.beyondPermittedSqKm, 2));
      row('Inside lease/diversion', fmtHa(r.legal.insidePermittedSqKm, 2));
      row('Outside any boundary', fmtHa(r.legal.unknownSqKm, 2));
    }
    for (const b of r.legal.boundaries) {
      row(BOUNDARY_GROUP[b.kind].label, `${b.name}${b.detail ? ` (${b.detail})` : ''} · ${b.source === 'wdpa' ? 'WDPA' : 'uploaded'}${b.lossSqKm > 0 ? ` · ${fmtHa(b.lossSqKm, 2)} cleared inside` : ''}`);
    }
    for (const reason of r.legal.reasons) para(`•  ${reason}`, 9, 70);
    para(r.legal.note, 8.5, 120);
  }

  heading('Assessment');
  for (const reason of r.priorityReasons ?? []) para(`•  ${reason}`);
  if (r.drivers?.length) {
    for (const d of r.drivers) {
      para(`${d.label} — ${fmtHa(d.area_sqkm)} (${d.confidence} confidence)`, 10, 20);
      for (const e of d.evidence) para(`     – ${e}`, 9, 80);
    }
  }

  // Imagery: before / after, change map
  const before = r.baseline?.status === 'ok' ? r.baseline : r.frames?.find((f) => f.label === 'T-60');
  const after = r.frames?.[0];
  if (before?.imageBase64 && after?.imageBase64) {
    heading('Imagery (Sentinel-2 L2A, 10 m)');
    ensure(70);
    const s = 58;
    doc.addImage(`data:image/jpeg;base64,${before.imageBase64}`, 'JPEG', M, y, s, s);
    doc.addImage(`data:image/jpeg;base64,${after.imageBase64}`, 'JPEG', M + s + 4, y, s, s);
    if (r.landChange?.changeMapBase64) {
      doc.addImage(`data:image/jpeg;base64,${after.imageBase64}`, 'JPEG', M + 2 * (s + 4), y, s, s);
      doc.addImage(`data:image/png;base64,${r.landChange.changeMapBase64}`, 'PNG', M + 2 * (s + 4), y, s, s);
      if (r.legal?.overlayBase64) doc.addImage(`data:image/png;base64,${r.legal.overlayBase64}`, 'PNG', M + 2 * (s + 4), y, s, s);
    }
    y += s + 4;
    doc.setFontSize(8.5).setTextColor(90)
      .text(`Before · ${before.date}`, M, y).text(`After · ${after.date}`, M + s + 4, y);
    if (r.landChange) doc.text('Change map', M + 2 * (s + 4), y);
    y += 6;
  }

  if (r.landChange) {
    heading(`Land change ${r.landChange.beforeDate} to ${r.landChange.afterDate}`);
    for (const c of CLASS_ORDER) {
      const v = r.landChange.classes[c];
      row(CLASS_META[c].label, `${fmtHa(v.area_sqkm, 2)}  (${fmtPct(v.share)} of clear area)`);
    }
    row('Forest cover', `${fmtPct(r.landChange.forestShareBefore)} -> ${fmtPct(r.landChange.forestShareAfter)}`);
    para(r.landChange.method, 8.5, 110);
  }

  if (r.recent) {
    heading(`Latest passes ${r.recent.previous.date} to ${r.recent.latest.date} (${r.recent.gapDays} days)`);
    if (r.recent.previous.imageBase64 && r.recent.latest.imageBase64) {
      ensure(50);
      const s = 42;
      doc.addImage(`data:image/jpeg;base64,${r.recent.previous.imageBase64}`, 'JPEG', M, y, s, s);
      doc.addImage(`data:image/jpeg;base64,${r.recent.latest.imageBase64}`, 'JPEG', M + s + 4, y, s, s);
      if (r.recent.reliable && r.recent.change?.changeMapBase64) {
        doc.addImage(`data:image/png;base64,${r.recent.change.changeMapBase64}`, 'PNG', M + s + 4, y, s, s);
      }
      y += s + 5;
    }
    row('Fresh loss', r.recent.reliable ? fmtHa(r.recent.lostSqKm, 2) : 'Not measured');
    if (r.recent.note) para(r.recent.note, 9, 110);
  }

  if (r.radar) {
    heading(`Sentinel-1 radar ${r.radar.latestDate}`);
    ensure(50);
    const s = 42;
    doc.addImage(`data:image/png;base64,${r.radar.referenceImageBase64}`, 'PNG', M, y, s, s);
    doc.addImage(`data:image/png;base64,${r.radar.latestImageBase64}`, 'PNG', M + s + 4, y, s, s);
    doc.addImage(`data:image/png;base64,${r.radar.changeMapBase64}`, 'PNG', M + s + 4, y, s, s);
    y += s + 5;
    row('Radar canopy loss', fmtHa(r.radar.lossSqKm, 2));
    row('Compared with', `${r.radar.referenceDates.join(', ')} (${r.radar.orbit})`);
    para(r.radar.method, 8.5, 110);
  }

  heading('Timeline (YOLOv11 cleared-area segmentation)');
  for (const f of [...(r.frames ?? [])].reverse()) {
    const area = f.status === 'ok' ? f.detections.reduce((s, d) => s + d.area_sqkm, 0) : null;
    row(f.label, `${f.date ?? 'no scene'} — ${f.status === 'ok' ? fmtHa(area) : f.reason ?? 'no clear image'}${f.cloudFraction != null ? ` · ${Math.round(f.cloudFraction * 100)}% cloud` : ''}`);
  }
  if (r.baseline) {
    const a = r.baseline.status === 'ok' ? r.baseline.detections.reduce((s, d) => s + d.area_sqkm, 0) : null;
    row('Year ago', `${r.baseline.date ?? 'no scene'} — ${r.baseline.status === 'ok' ? fmtHa(a) : 'no clear image'}`);
  }
  if (r.yoloCorroborated === false) para('YOLO detections were not confirmed by spectral change and are treated as unverified.', 9, 110);

  heading('Impact');
  row('New forest loss', fmtHa(r.lostSqKm ?? 0, 2));
  if (r.carbon) row('Carbon released', `~${fmtTonnes(r.carbon.co2Tonnes)} CO2 (upper bound)`);
  if (r.risk) {
    row('Flood/landslide', `${r.risk.level.toUpperCase()} (${r.risk.score}/${r.risk.maxScore})`);
    for (const reason of r.risk.reasons) para(`•  ${reason}`, 9, 70);
    if (r.risk.downstreamPlaces.length) para(`Downhill settlements: ${r.risk.downstreamPlaces.slice(0, 12).join(', ')}`, 9, 70);
  }
  if (r.fires) row('Active fires', r.fires.enabled ? `${r.fires.hotspots.length} hotspot(s) within ${r.fires.radiusKm} km, last ${r.fires.days} days` : 'Not checked (FIRMS key not configured)');

  heading('Data sources');
  para('Sentinel-2 L2A and Sentinel-1 RTC (ESA Copernicus, via Microsoft Planetary Computer) · Roboflow YOLOv11 deforestation segmentation · ISRO Bhuvan (NRSC) LULC 1:50K and state boundaries · World Database on Protected Areas (UNEP-WCMC/IUCN) · OpenStreetMap (Overpass) · NASA FIRMS VIIRS · Open-Meteo (Copernicus DEM, rainfall).', 8.5, 90);
  para('Automated screening output. Verify on the ground before enforcement action.', 8.5, 120);

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i).setFontSize(8).setTextColor(150).text(`CanopyWatch · ${r.aoi_id} · page ${i}/${pages}`, W / 2, 292, { align: 'center' });
  }
  return doc;
}

export function downloadReport(r: AreaRecord) {
  const name = (r.name ?? r.aoi_id).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
  buildReportPdf(r).save(`canopywatch-${name || r.aoi_id}.pdf`);
}
