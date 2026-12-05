// Builds backend/data/districts/<state>.json for Autopilot from geoBoundaries.
//
//   npx tsx scripts/build_districts.ts                       # Karnataka, Kerala, Goa (downloads)
//   npx tsx scripts/build_districts.ts --states "Odisha,Goa" --adm1 ./IND_ADM1.geojson --adm2 ./IND_ADM2.geojson
//
// Sources (credited in the README):
//   districts  geoBoundaries IND ADM2 (2021) — ODbL 1.0; source: LGD (lgdirectory.gov.in) via Pathways Data
//   states     geoBoundaries IND ADM1 (2011) — CC BY 2.5 IN; source: DataMeet India community
// ADM2 has no state field, so each district is assigned to the state polygon
// around its centroid. Coordinates are rounded to 5 decimals (~1 m).
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { assignState, featureRings, makeDistrict, roundRings, slugify, type StateFile } from '../backend/autopilot/districts';

const SNAPSHOT = 'https://www.geoboundaries.org/data/snapshots/1c423398df24ddf6e730b116567d2181c9782778d0459c3f3b76ca2f9f12b6bc/gbOpen/IND';
const URLS = {
  adm1: `${SNAPSHOT}/ADM1/geoBoundaries-IND-ADM1_simplified.geojson`,
  adm2: `${SNAPSHOT}/ADM2/geoBoundaries-IND-ADM2_simplified.geojson`,
};

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function readGeoJson(source: string): Promise<any> {
  if (/^https?:\/\//.test(source)) {
    console.log(`Downloading ${source}`);
    const res = await fetch(source);
    if (!res.ok) throw new Error(`${source}: HTTP ${res.status}`);
    return res.json();
  }
  return JSON.parse(readFileSync(source, 'utf8'));
}

async function main() {
  const wanted = (arg('states') ?? 'Karnataka,Kerala,Goa').split(',').map((s) => s.trim()).filter(Boolean);
  const out = arg('out') ?? path.join(process.cwd(), 'backend', 'data', 'districts');
  const [adm1, adm2] = await Promise.all([readGeoJson(arg('adm1') ?? URLS.adm1), readGeoJson(arg('adm2') ?? URLS.adm2)]);

  const states = (adm1.features ?? []).map((f: any) => ({ name: String(f.properties?.shapeName ?? ''), rings: featureRings(f.geometry) }));
  const missing = wanted.filter((w) => !states.some((s: any) => s.name.toLowerCase() === w.toLowerCase()));
  if (missing.length) throw new Error(`Not in ADM1: ${missing.join(', ')} (have: ${states.map((s: any) => s.name).join(', ')})`);
  const targets = states.filter((s: any) => wanted.some((w) => w.toLowerCase() === s.name.toLowerCase()));

  mkdirSync(out, { recursive: true });
  for (const st of targets) {
    const districts = [];
    for (const f of adm2.features ?? []) {
      const rings = featureRings(f.geometry);
      if (assignState(rings, [st]) !== st.name) continue;
      // The district must not belong more to another state (shared borders)
      if (assignState(rings, states) !== st.name) continue;
      const name = String(f.properties?.shapeName ?? 'Unnamed');
      districts.push(makeDistrict(name, st.name, roundRings(rings), f.properties?.shapeID));
    }
    districts.sort((a, b) => a.name.localeCompare(b.name));
    const file: StateFile = {
      state: st.name,
      source: {
        name: 'geoBoundaries IND ADM2 (districts, 2021) assigned to IND ADM1 states',
        license: 'ODbL 1.0 (districts, source LGD via Pathways Data) · CC BY 2.5 IN (states, DataMeet)',
        url: 'https://www.geoboundaries.org/countryDownloads.html',
        note: 'Indicative boundaries for choosing what to monitor — not for legal use.',
      },
      districts,
    };
    const target = path.join(out, `${slugify(st.name)}.json`);
    writeFileSync(target, JSON.stringify(file));
    const kb = Math.round(JSON.stringify(file).length / 1024);
    console.log(`${st.name}: ${districts.length} districts → ${path.relative(process.cwd(), target)} (${kb} KB)`);
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
