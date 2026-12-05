import { jsPDF } from 'jspdf';
import type { AreaRecord, CitizenReport, EvidenceRecord, MyReport, Verification } from './api';
import { BOUNDARY_GROUP, CLASS_META, CLASS_ORDER, PRIORITY_META, VERDICT_META, fmtCoords, fmtHa, fmtPct, fmtTonnes, mapsLink } from './format';
import { applicableLaws } from './laws';

/** Extras for an officer-grade report: registered fingerprint, QR, field verdict. */
export interface ReportExtras {
  /** Registered fingerprint (POST /api/evidence). */
  evidence?: Pick<EvidenceRecord, 'ref' | 'hash' | 'issuedAt'> | null;
  /** PNG data URL of a QR code pointing at verifyUrl. */
  qrDataUrl?: string | null;
  /** Public page that checks the fingerprint (#/evidence/<ref>). */
  verifyUrl?: string | null;
  /** Field verification of the alert for this area, if any. */
  verification?: Verification | null;
}

type Doc = jsPDF;

/**
 * Scale bar, north arrow and a label on a satellite image placed at (x, y),
 * s mm square, covering widthKm on the ground.
 */
export function annotateImage(doc: Doc, x: number, y: number, s: number, label: string, widthKm: number) {
  // Label badge (top-left)
  doc.setFont('helvetica', 'bold').setFontSize(7);
  const lw = doc.getTextWidth(label) + 3;
  doc.setFillColor(0, 0, 0).rect(x + 1.5, y + 1.5, lw, 4.2, 'F');
  doc.setTextColor(255).text(label, x + 3, y + 4.6);
  // North arrow (top-right)
  const nx = x + s - 5, ny = y + 3;
  doc.setFillColor(255, 255, 255).setDrawColor(0).setLineWidth(0.2);
  doc.triangle(nx, ny, nx - 1.8, ny + 4.5, nx + 1.8, ny + 4.5, 'FD');
  doc.setFont('helvetica', 'bold').setFontSize(6.5).setTextColor(255).text('N', nx, ny + 8, { align: 'center' });
  // Scale bar (bottom-left): the largest of 100/250/500/1000 m that fits in 45% of the width
  const mmPerKm = s / Math.max(widthKm, 0.01);
  const lenM = [1000, 500, 250, 100].find((m) => (m / 1000) * mmPerKm <= s * 0.45) ?? 100;
  const len = (lenM / 1000) * mmPerKm;
  const bx = x + 2, by = y + s - 3.2;
  doc.setFillColor(0, 0, 0).rect(bx - 0.6, by - 3.6, len + 1.2, 5.2, 'F');
  doc.setFillColor(255, 255, 255).rect(bx, by, len / 2, 1, 'F');
  doc.setDrawColor(255).setLineWidth(0.25).rect(bx + len / 2, by, len / 2, 1, 'S');
  doc.setFont('helvetica', 'normal').setFontSize(6).setTextColor(255)
    .text(lenM >= 1000 ? `${lenM / 1000} km` : `${lenM} m`, bx, by - 0.8);
  doc.setLineWidth(0.2);
}

/**
 * jsPDF's built-in fonts only cover WinAnsi: "≥", "→", "≈", "₂" etc. render as
 * garbage (CLAUDE.md error log). Every dynamic string goes through this.
 */
export function pdfSafe(t: string): string {
  return t.replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/→/g, '->').replace(/←/g, '<-').replace(/≈/g, '~')
    .replace(/₂/g, '2').replace(/²/g, '2').replace(/×/g, 'x').replace(/[^\x00-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026]/g, '');
}

/** One-click evidence report for forest officials: location, timeline, imagery, causes, sources. */
export function buildReportPdf(r: AreaRecord, generatedAt = new Date(), extras: ReportExtras = {}): jsPDF {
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
  doc.setTextColor(52, 211, 153).setFont('helvetica', 'bold').setFontSize(18).text('VanRakshak', M, 13);
  doc.setTextColor(230).setFontSize(10).setFont('helvetica', 'normal')
    .text('Forest change evidence report - preliminary, for field verification', M, 20)
    .text(`Generated ${generatedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC`, M, 25);
  const pm = PRIORITY_META[r.priority ?? 'pending'];
  doc.setTextColor(255).setFont('helvetica', 'bold').setFontSize(12).text(`Priority: ${pm.label.toUpperCase()}`, W - M, 15, { align: 'right' });
  if (extras.evidence) doc.setFont('courier', 'bold').setFontSize(9).setTextColor(200).text(`Ref ${extras.evidence.ref}`, W - M, 22, { align: 'right' });
  y = 38;

  // ── Summary box: the six facts an officer needs before reading further ──
  {
    const lostHa = (r.lostSqKm ?? 0) * 100;
    const cause = r.drivers?.filter((d) => d.type !== 'regrowth').map((d) => d.label.replace(/\s*\(.*?\)/g, '')).slice(0, 2).join(', ');
    const v = extras.verification;
    const cells: [string, string][] = [
      ['New forest loss (1 yr)', lostHa > 0 ? fmtHa(r.lostSqKm ?? 0, 2) : 'None detected'],
      ['Likely cause', cause || '-'],
      ['Evidence score', r.confidence ? `${r.confidence.score}/100 - ${r.confidence.confirmation}` : '-'],
      ['Legal check', r.legal ? VERDICT_META[r.legal.verdict].label : 'Not assessed'],
      ['CO2 released (est.)', r.carbon && lostHa > 0 ? `~${fmtTonnes(r.carbon.co2Tonnes)}` : '-'],
      ['Field verification', v ? `${v.verdict === 'confirmed' ? 'Confirmed' : v.verdict === 'false_alarm' ? 'False alarm' : 'Inconclusive'}${v.by ? ` by ${v.by}` : ''}, ${v.at.slice(0, 10)}` : 'Pending'],
    ];
    const boxH = 6 + Math.ceil(cells.length / 2) * 10;
    doc.setFillColor(243, 246, 244).setDrawColor(210).roundedRect(M, y, W - 2 * M, boxH, 2, 2, 'FD');
    const colW = (W - 2 * M) / 2;
    cells.forEach(([k, val], i) => {
      const cx = M + 4 + (i % 2) * colW, cy = y + 6 + Math.floor(i / 2) * 10;
      doc.setFont('helvetica', 'normal').setFontSize(7.5).setTextColor(110).text(pdfSafe(k).toUpperCase(), cx, cy);
      doc.setFont('helvetica', 'bold').setFontSize(10).setTextColor(20).text(doc.splitTextToSize(pdfSafe(val), colW - 8)[0], cx, cy + 4.6);
    });
    y += boxH + 4;
  }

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

  const laws = applicableLaws(r);
  if (laws.length) {
    heading('Provisions that may apply');
    for (const l of laws) {
      para(`${l.act} - ${l.section}`, 9.5, 20);
      para(`     ${l.why}`, 9, 80);
    }
    para('Pointers for the investigating officer, chosen from what the scan found. Not a legal finding.', 8.5, 120);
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
    const wKm = r.extentKm?.width ?? 1.28;
    annotateImage(doc, M, y, s, `BEFORE ${before.date ?? ''}`.trim(), wKm);
    annotateImage(doc, M + s + 4, y, s, `AFTER ${after.date ?? ''}`.trim(), wKm);
    if (r.landChange?.changeMapBase64) annotateImage(doc, M + 2 * (s + 4), y, s, 'CHANGE MAP', wKm);
    y += s + 4;
    doc.setFont('helvetica', 'normal').setFontSize(8.5).setTextColor(90)
      .text(`Before · ${before.date}`, M, y).text(`After · ${after.date}`, M + s + 4, y);
    if (r.landChange) doc.text('Change map', M + 2 * (s + 4), y);
    y += 4;
    if (r.bbox) {
      doc.setFontSize(7.5).setTextColor(120).text(pdfSafe(
        `Tile corners: NW ${r.bbox.maxLat.toFixed(5)}, ${r.bbox.minLng.toFixed(5)}  ·  SE ${r.bbox.minLat.toFixed(5)}, ${r.bbox.maxLng.toFixed(5)}  ·  ${wKm} km wide, north up`), M, y);
      y += 4;
    }
    y += 2;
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

  // ── Field verification and sign-off (only when there is something to verify) ──
  if ((r.lostSqKm ?? 0) > 0 || (r.legal && r.legal.verdict !== 'no_loss')) {
    heading('Field verification and sign-off');
    const v = extras.verification;
    if (v) {
      row('Recorded verdict', `${v.verdict === 'confirmed' ? 'Confirmed on the ground' : v.verdict === 'false_alarm' ? 'False alarm' : 'Could not tell'}${v.by ? ` - ${v.by}` : ''} - ${v.at.replace('T', ' ').slice(0, 16)} UTC`);
      if (v.distanceM != null) row('Checked from', `${v.distanceM} m from the alert spot (phone GPS${v.accuracyM != null ? `, +/-${v.accuracyM} m` : ''})`);
      // ASCII only: jsPDF's built-in fonts can't draw arrows or Indian scripts (CLAUDE.md)
      if (v.relay) row('Relayed', `Phone-to-phone by QR with no network, from ${v.relay.from} (${v.relay.hops} hop(s)); fingerprint checked by the server: intact`);
      if (v.note) row('Field note', v.note);
    }
    ensure(34);
    const colW = (W - 2 * M - 8) / 2;
    const block = (x: number, title: string) => {
      doc.setFont('helvetica', 'bold').setFontSize(9).setTextColor(40).text(title, x, y);
      doc.setFont('helvetica', 'normal').setFontSize(8.5).setTextColor(90);
      ['Name and designation', 'Date and time of visit', 'Signature and seal'].forEach((label, i) => {
        const ly = y + 8 + i * 8;
        doc.text(label, x, ly);
        doc.setDrawColor(170).line(x + 36, ly + 0.5, x + colW, ly + 0.5);
      });
    };
    block(M, 'Verifying officer (site visit)');
    block(M + colW + 8, 'Range Forest Officer (countersign)');
    y += 32;
  }

  // ── Evidence integrity: registered fingerprint + QR to check it ──
  if (extras.evidence) {
    heading('Evidence integrity');
    ensure(36);
    const qr = 30;
    const textW = W - 2 * M - (extras.qrDataUrl ? qr + 6 : 0);
    const top = y;
    const line = (k: string, v: string, mono = false) => {
      doc.setFont('helvetica', 'bold').setFontSize(8.5).setTextColor(60).text(k, M, y);
      doc.setFont(mono ? 'courier' : 'helvetica', 'normal').setFontSize(mono ? 8 : 8.5).setTextColor(30);
      const lines = doc.splitTextToSize(pdfSafe(v), textW - 30);
      doc.text(lines, M + 30, y);
      y += lines.length * 4 + 1.2;
    };
    line('Reference', extras.evidence.ref, true);
    line('SHA-256', extras.evidence.hash, true);
    line('Registered', `${extras.evidence.issuedAt.replace('T', ' ').slice(0, 19)} UTC`);
    if (extras.verifyUrl) line('Check online', extras.verifyUrl);
    doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(110);
    const note = doc.splitTextToSize('The fingerprint covers the figures above and every satellite image in this report. Scan the code (or open the link) to confirm the report has not been altered since it was issued.', textW);
    doc.text(note, M, y + 1);
    y += note.length * 3.6 + 2;
    if (extras.qrDataUrl) doc.addImage(extras.qrDataUrl, 'PNG', W - M - qr, top - 3, qr, qr);
    y = Math.max(y, top + qr);
  }

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i).setFont('helvetica', 'normal').setFontSize(8).setTextColor(150)
      .text(`VanRakshak · ${r.aoi_id}${extras.evidence ? ` · Ref ${extras.evidence.ref}` : ''} · page ${i}/${pages}`, W / 2, 292, { align: 'center' });
  }
  return doc;
}

/** Public URL of the evidence-check page for a reference. */
export const evidenceUrl = (ref: string, origin = typeof window !== 'undefined' ? window.location.origin : '') => `${origin}/#/evidence/${ref}`;

/**
 * Origin a phone can open. On localhost, a printed QR pointing at localhost is
 * useless, so prefer PUBLIC_URL or this PC's Wi-Fi address (from /api/field/status).
 */
export async function shareOrigin(fieldUrls?: () => Promise<string[]>): Promise<string> {
  const here = typeof window !== 'undefined' ? window.location.origin : '';
  if (!/\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(here) || !fieldUrls) return here;
  const urls = await fieldUrls().catch(() => [] as string[]);
  const pick = urls.find((u) => /^https?:\/\//.test(u));
  return pick ? pick.replace(/\/mobile-app\/?$/, '').replace(/\/+$/, '') : here;
}

async function qrFor(url: string): Promise<string | null> {
  try {
    const QRCode = (await import('qrcode')).default;
    return await QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' });
  } catch { return null; }
}

/**
 * Registers the report's fingerprint, renders the QR code and builds the PDF.
 * Works offline too: without the server it falls back to a plain report.
 */
export async function buildOfficialReport(r: AreaRecord, deps: {
  issue: (kind: 'area', id: string) => Promise<EvidenceRecord>;
  verification?: Verification | null;
  now?: Date;
  fieldUrls?: () => Promise<string[]>;
}): Promise<jsPDF> {
  const evidence = await deps.issue('area', r.aoi_id).catch(() => null);
  const verifyUrl = evidence ? evidenceUrl(evidence.ref, await shareOrigin(deps.fieldUrls)) : null;
  const qrDataUrl = verifyUrl ? await qrFor(verifyUrl) : null;
  return buildReportPdf(r, deps.now ?? new Date(), { evidence, qrDataUrl, verifyUrl, verification: deps.verification ?? null });
}

// ── Citizen acknowledgement receipt ─────────────────────────────────────────

const CATEGORY_LABEL: Record<string, string> = {
  logging: 'Tree felling / logging', mining: 'Mining / quarrying', fire: 'Forest fire',
  encroachment: 'Encroachment', construction: 'Construction / roads', other: 'Other',
};

/** One-page receipt the citizen keeps as proof that they reported it. */
export function buildReceiptPdf(r: CitizenReport | MyReport, opts: {
  reporterName?: string | null;
  evidence?: Pick<EvidenceRecord, 'ref' | 'hash' | 'issuedAt'> | null;
  qrDataUrl?: string | null;
  verifyUrl?: string | null;
  photoDataUrl?: string | null;
  generatedAt?: Date;
} = {}): jsPDF {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const W = 210, M = 16;
  const gen = opts.generatedAt ?? new Date();
  doc.setFillColor(11, 15, 12).rect(0, 0, W, 28, 'F');
  doc.setTextColor(52, 211, 153).setFont('helvetica', 'bold').setFontSize(17).text('VanRakshak', M, 12);
  doc.setTextColor(230).setFont('helvetica', 'normal').setFontSize(10).text('Acknowledgement of a citizen forest report', M, 19);
  doc.setFontSize(8.5).text(`Issued ${gen.toISOString().replace('T', ' ').slice(0, 16)} UTC`, M, 24);
  if (opts.evidence) doc.setFont('courier', 'bold').setFontSize(10).setTextColor(255).text(`Ref ${opts.evidence.ref}`, W - M, 14, { align: 'right' });

  let y = 40;
  doc.setTextColor(30).setFont('helvetica', 'normal').setFontSize(10.5);
  const intro = doc.splitTextToSize(pdfSafe(`Thank you${opts.reporterName ? `, ${opts.reporterName}` : ''}. Your report was received and recorded on ${new Date(r.createdAt).toUTCString()}. It has been shared with forest officers${r.nearbyAois.length ? ' and attached to the watched area(s) nearby' : ''}. Keep this receipt as your record.`), W - 2 * M);
  doc.text(intro, M, y);
  y += intro.length * 5 + 4;

  const row = (k: string, v: string) => {
    doc.setFont('helvetica', 'bold').setFontSize(9.5).setTextColor(70).text(k, M, y);
    doc.setFont('helvetica', 'normal').setTextColor(25);
    const lines = doc.splitTextToSize(pdfSafe(v), W - 2 * M - 45);
    doc.text(lines, M + 45, y);
    y += lines.length * 4.6 + 1.6;
  };
  row('Report number', r.id);
  row('What was seen', CATEGORY_LABEL[r.category] ?? r.category);
  row('Location', `${r.coords.lat.toFixed(5)}, ${r.coords.lng.toFixed(5)} (${r.locationSource === 'exif' ? 'from photo GPS' : r.locationSource === 'device' ? 'from phone location' : 'picked on map'})`);
  row('Map link', mapsLink(r.coords));
  if (r.note) row('Your note', r.note);
  row('Photo', r.photoMime ? 'Attached (fingerprinted below)' : 'None');
  if ('statusLabel' in r) row('Status today', r.statusLabel);
  if (r.verification) row('Field check', `${r.verification.verdict.replace('_', ' ')}${r.verification.by ? ` by ${r.verification.by}` : ''} on ${r.verification.at.slice(0, 10)}`);

  if (opts.photoDataUrl) {
    y += 2;
    try {
      const type = opts.photoDataUrl.startsWith('data:image/png') ? 'PNG' : 'JPEG';
      const props = doc.getImageProperties(opts.photoDataUrl);
      const w = 70, h = Math.min(70, (props.height / props.width) * w);
      doc.addImage(opts.photoDataUrl, type, M, y, w, h);
      y += h + 4;
    } catch { /* unsupported image format (e.g. WebP) — the receipt still stands */ }
  }

  if (opts.evidence) {
    y = Math.max(y, 150);
    doc.setDrawColor(200).line(M, y, W - M, y);
    y += 7;
    const qr = 34;
    doc.setFont('helvetica', 'bold').setFontSize(10).setTextColor(30).text('Proof of filing', M, y);
    y += 5;
    doc.setFont('helvetica', 'normal').setFontSize(8.5).setTextColor(80);
    const lines = doc.splitTextToSize(pdfSafe(`This receipt is registered under reference ${opts.evidence.ref}. Its SHA-256 fingerprint covers your report, location, time and photo. Scan the code to confirm it is genuine${opts.verifyUrl ? `: ${opts.verifyUrl}` : ''}.`), W - 2 * M - qr - 6);
    doc.text(lines, M, y);
    doc.setFont('courier', 'normal').setFontSize(7.5).setTextColor(40).text(doc.splitTextToSize(opts.evidence.hash, W - 2 * M - qr - 6), M, y + lines.length * 4 + 3);
    if (opts.qrDataUrl) doc.addImage(opts.qrDataUrl, 'PNG', W - M - qr, y - 5, qr, qr);
  }
  doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(150)
    .text('VanRakshak - citizen report acknowledgement. Reports are reviewed by forest officers; false reports may be ignored.', W / 2, 290, { align: 'center' });
  return doc;
}

const toDataUrl = async (url: string): Promise<string | null> => {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!/jpe?g|png/.test(blob.type)) return null; // jsPDF can't embed WebP
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch { return null; }
};

/** Registers the receipt's fingerprint and downloads the PDF. */
export async function downloadReceipt(r: CitizenReport | MyReport, deps: {
  issue: (kind: 'report', id: string) => Promise<EvidenceRecord>;
  reporterName?: string | null;
  fieldUrls?: () => Promise<string[]>;
}) {
  const evidence = await deps.issue('report', r.id).catch(() => null);
  const verifyUrl = evidence ? evidenceUrl(evidence.ref, await shareOrigin(deps.fieldUrls)) : null;
  const [qrDataUrl, photoDataUrl] = await Promise.all([
    verifyUrl ? qrFor(verifyUrl) : Promise.resolve(null),
    r.photoMime ? toDataUrl(`/api/reports/${r.id}/photo`) : Promise.resolve(null),
  ]);
  buildReceiptPdf(r, { reporterName: deps.reporterName, evidence, qrDataUrl, verifyUrl, photoDataUrl }).save(`vanrakshak-receipt-${r.id}.pdf`);
}

/** Plain report, built offline (kept for callers that don't need the fingerprint). */
export function downloadReport(r: AreaRecord) {
  buildReportPdf(r).save(reportFileName(r));
}

export const reportFileName = (r: AreaRecord) =>
  `vanrakshak-${(r.name ?? r.aoi_id).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || r.aoi_id}.pdf`;
