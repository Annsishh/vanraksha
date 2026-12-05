import type { AreaRecord } from './api';

// ---------------------------------------------------------------------------
// Legal provisions that may apply to a detected clearing, chosen from what the
// scan found (forest baseline, protected areas, boundaries, cause). Printed on
// the evidence report to point the officer at the right Act — it is guidance
// for the officer's assessment, never a legal finding.
// ---------------------------------------------------------------------------

export interface LawRef { act: string; section: string; why: string }

const FCA = 'Van (Sanrakshan Evam Samvardhan) Adhiniyam, 1980 (Forest (Conservation) Act)';
const IFA = 'Indian Forest Act, 1927';
const WPA = 'Wildlife (Protection) Act, 1972';
const MMDR = 'Mines and Minerals (Development and Regulation) Act, 1957';
const EPA = 'Environment (Protection) Act, 1986';

export function applicableLaws(r: AreaRecord): LawRef[] {
  const lost = (r.lostSqKm ?? 0) > 0 || (r.legal?.verdict ?? 'no_loss') !== 'no_loss';
  if (!lost) return [];
  const out: LawRef[] = [];
  const add = (l: LawRef) => { if (!out.some((x) => x.act === l.act && x.section === l.section)) out.push(l); };

  const hits = (r.legal?.boundaries ?? []).filter((b) => b.lossSqKm > 0);
  const pas = r.protectedAreas ?? [];
  const names = [...pas.map((p) => `${p.kind} ${p.name}`), ...hits.map((b) => `${b.kind} ${b.name} ${b.detail ?? ''}`)].join(' | ').toLowerCase();
  const drivers = new Set((r.drivers ?? []).map((d) => d.type));
  const permittedOnly = r.legal?.verdict === 'permitted';

  if (!permittedOnly && (r.isro?.forestBaseline || r.landChange || hits.length)) {
    add({ act: FCA, section: 'Section 2', why: 'Using forest land for non-forest purposes, or clearing naturally grown trees, needs prior Central Government approval (PARIVESH).' });
  }
  if (hits.some((b) => b.kind === 'reserved_forest') || /reserve[d]? forest/.test(names)) {
    add({ act: IFA, section: 'Section 26', why: 'Clearing, felling, quarrying or setting fire inside a reserved forest is prohibited.' });
  }
  if (/protected forest/.test(names)) {
    add({ act: IFA, section: 'Section 33', why: 'Acts prohibited in a protected forest, as notified by the State.' });
  }
  if (/sanctuary|tiger reserve/.test(names)) {
    add({ act: WPA, section: 'Section 29', why: 'Destroying or damaging habitat in a sanctuary without a permit is prohibited.' });
  }
  if (/national park|tiger reserve/.test(names)) {
    add({ act: WPA, section: 'Section 35(6)', why: 'Destroying or damaging habitat in a national park without a permit is prohibited.' });
  }
  if (drivers.has('mining') && !permittedOnly) {
    add({ act: MMDR, section: 'Sections 4(1) and 21', why: 'Mining outside a valid mining lease is an offence; illegally raised mineral can be seized.' });
  }
  if (drivers.has('logging')) {
    add({ act: IFA, section: 'Section 41 (State transit rules)', why: 'Moving felled timber requires a transit pass — check depots and roads near the site.' });
  }
  if (drivers.has('fire') && !out.some((l) => l.act === IFA && l.section === 'Section 26')) {
    add({ act: IFA, section: 'Sections 26 and 79', why: 'Kindling fire in forest is prohibited; villagers and staff must help prevent and report it.' });
  }
  if (/eco[- ]sensitive/.test(names)) {
    add({ act: EPA, section: 'Section 3 (ESZ notification)', why: 'Activities in a notified eco-sensitive zone are regulated by its notification.' });
  }
  return out;
}
