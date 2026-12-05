# VanRakshak: HackBites build plan (brief for Claude Code)

**Event:** HackBites 4.0, 5–6 Dec 2026.

**Scope:** add exactly three features to the existing app:
1. a **3D forest simulator** where you cut trees and VanRakshak raises a critical alert and sends an SMS;
2. **Autopilot for a whole district**, so nobody has to type coordinates;
3. **airplane-mode message transfer** between phones.

Reuse what already exists wherever possible. Do not rebuild existing features.

---

## 0. How the team uses this file
1. Put this file in the repo root as `HACKATHON_PLAN.md` (next to `CLAUDE.md`) and commit it.
2. Each workstream gets its own person, branch and Claude Code session:
   - **A** Autopilot: `feat/autopilot`
   - **B1** Simulator backend: `feat/sim-backend`
   - **B2** Simulator 3D front end: `feat/sim-3d`
   - **C** Airplane-mode transfer: `feat/airplane-transfer`
3. Paste the kickoff prompt for your workstream from section 8.
4. Merge in the order given in section 7. Commit small and often. The history should show the work being done during the event.

---

## 1. The demo we are building towards (about 3 minutes)
1. **Simulator (clearly labelled SIMULATION).** A 3D forest representing a real 1.28 km tile inside a real protected area. A judge takes the chainsaw or clear-fell tool and cuts about 1–2 ha. The HUD shows "Canopy lost: 1.6 ha".
2. **Satellite pass.** A Sentinel-2 + Sentinel-1 pass sweeps over. The forest state becomes synthetic satellite data and runs through the **real** VanRakshak pipeline, the same code that scans real Sentinel-2:
   - spectral change ✓
   - radar ✓
   - legal check: inside a protected area, so likely illegal
   - result: **CRITICAL**
3. **Alert.** The dashboard updates live. Telegram, SMS and a voice call reach the guard's phone, each prefixed "[SIMULATION]".
4. **Airplane mode.**
   - The guard's phone has no network. A colleague's phone passes the alert to it by animated QR.
   - The guard files a field check (verdict, note, GPS, small photo) while offline and hands it back by QR.
   - The colleague's phone gets signal and syncs. The dashboard shows **Verified on ground ✓ · relayed · fingerprint/signature valid**.
   - A tampered copy is rejected.
5. **Autopilot.** "That was one tile. Autopilot watches a whole district." Using real Sentinel-2 data: a district is picked, no coordinates are typed, and flagged tiles are found automatically. Each flagged tile gets the same full report as a point scan.

---

## 2. Project context (read before coding)
VanRakshak monitors forest loss in India by satellite.

- **Stack:**
  - Express + React/Vite in TypeScript
  - Kafka + Redis
  - Sentinel-2/1 imagery from Microsoft Planetary Computer
  - a ranger PWA in `mobile-app/`
- **Read first:** `README.md`, and `CLAUDE.md`, whose Error Log records lessons already learned.

**Key files and seams:**
- **`backend/pipeline.ts`.** `processMonitoringJob(job, deps)` runs a scan.
  - `PipelineDeps` injects every data source: `fetchTimeseries`, `fetchBands`, `fetchRecentPair`, `fetchRadar`, `fetchLandcover`, `fetchNdviSeries`, `fetchBiomass`, `detect`, `context`, `afterScan`, `now`.
  - **This is where the simulator plugs in.**
- **`server.ts`** (about lines 60–160). Builds the real deps and wires the scan worker, region workers, notifier, Telegram bot and scheduler.
- **`backend/regions.ts`.** Region scans:
  - `planRegion` splits a rectangle into 1.28 km tiles (`MAX_REGION_TILES` = 64).
  - `processRegionTile` runs a cheap year-over-year screen per tile.
  - Promotion to full scans is controlled by `REGION_FLAG_SQKM` and `MAX_PROMOTIONS`.
  - **Autopilot builds on this.**
- **`backend/scheduler.ts`.** Timer-based rescan sweep, FIRMS fire sweep, escalation.
- **`backend/data_fetcher/sentinel_fetcher.ts`.**
  - STAC search and band data types: `BandStack` (reflectance 0–0.5), `WindowResult`, `TimeseriesResult`, `RecentPair`, `NdviPoint`.
  - `sentinel1_fetcher.ts` provides `RadarStack` and `Backscatter` (linear gamma-nought).
- **`backend/analysis/land_change.ts`.**
  - Defines `PixelBands` and `THRESHOLDS`.
  - `classifyPixel` returns `vegetation_loss | bare_soil | built_up | burned | water | regrowth`.
  - Related files: `radar_change.ts` (`RADAR_THRESHOLDS`), `drivers.ts`, `confidence.ts`, `seasonal.ts`, `legal/assess.ts`.
- **`backend/sources/landcover.ts`.** WorldCover + IO LULC reference with a forest share per tile. Use it for the Autopilot forest mask.
- **`backend/alerts/*`.**
  - `evaluate.ts` (`onScanComplete`) creates alerts.
  - Channels: Telegram, WhatsApp, SMS, Twilio voice.
  - Translations in `i18n` (en/hi/kn).
  - `AlertEvent.test` alerts are labelled TEST and kept out of accuracy stats via `isModelAlert()` in `backend/analysis/accuracy.ts`.
- **`backend/evidence.ts`.** `canonicalJson` + `sha256` fingerprints, already used for the PDF seal. Reuse them for the airplane transfer.
- **`mobile-app/`** (the ranger PWA):

  | Piece | Role |
  |---|---|
  | `public/sw.js` | offline cache |
  | `src/lib/kv.ts` | IndexedDB storage |
  | `src/lib/outbox.ts` | queued field checks, `flushOutbox` |
  | `src/lib/live.ts` | knows when the phone is offline / in airplane mode |
  | `src/lib/useField.ts` | field state |
  | `src/components/AlertDetail.tsx` | alert screen |

- **QR codes that already exist:**
  - `src/components/FieldDispatch.tsx` (dashboard QR that opens the app on a phone)
  - `src/lib/pdf.ts` (evidence seal)
  - Both use the `qrcode` package.
- **`src/`.** Web app. Hash routes live in `src/lib/route.ts` (the `Tab` union); views live in `src/components/`.
- **`tests/`.** Vitest with injected fakes.
- **Grid size.** `BAND_SIZE_PX` is 128 px, one 1.28 km tile at 10 m.

---

## 3. Ground rules (every workstream)
- **Follow `CLAUDE.md`:** plan first, add tests with every change, and log new gotchas in its Error Log.
- **Before every commit:** `npm run lint` and `npm test` pass.
- **Thresholds:** never change production detection thresholds to make a feature work. The simulator must satisfy the real rules.
- **Label everything simulated:**
  - watch name `SIM · …`
  - a new field `AlertEvent.simulation = true`
  - a `[SIMULATION]` prefix in every channel and language, including the voice script
  - excluded from accuracy and alert counts (extend `isModelAlert`)
  - a SIM badge in the UI
- **No real messages from tests.** Use the throwaway-server pattern described in CLAUDE.md for manual checks.
- **Where new code goes:**
  - new modules: `backend/autopilot/`, `backend/sim/`, `src/sim/`, `src/autopilot/`, `mobile-app/src/lib/transfer.ts`
  - shared files (`server.ts`, `backend/app.ts`, `src/lib/route.ts`, nav) change only at small, clearly marked integration points
- **Shared types:** put them in dependency-free files (as with `backend/scan_stages.ts`) so the browser bundle doesn't pull in Node modules.
- **Feature flags:** `SIM_ENABLED` and `AUTOPILOT_ENABLED`. Document every new env var in `.env.example` and the README.
- **Credits:** list every new library or dataset in a README "Credits" section. The rulebook requires telling the jury.
- **Off limits:**
  - paid services
  - secrets in code
  - CDN loads in the phone app (it must work offline)

---

## 4. Workstream A: Autopilot (whole district)
**Goal:**
1. The ranger opens **Autopilot** on the Scan page and picks a **district** instead of a point (or uses an uploaded division/range boundary).
2. VanRakshak tiles all the forest in it, screens every tile, and promotes suspicious tiles to full scans. Flagged tiles get the same features as normal points.
3. With **Autopilot ON**, it re-screens automatically whenever a new Sentinel-2 image covers the district.

**A1. District boundaries**
- Bundle simplified district polygons for the demo states only (2–4 states), for example from geoBoundaries IND ADM2 (simplified GeoJSON, CC BY 4.0) or DataMeet.
- Add `scripts/build_districts.ts`. It turns the downloaded file into `backend/data/districts/<state>.json`, with `{id, name, state, geometry}` per district and coordinates rounded to 5 decimals.
  - If the source has no state names, assign each district to a state by checking which state polygon contains its centroid.
  - Credit the source; the boundaries are indicative only.
- Also accept a polygon uploaded through the existing Boundaries feature, as a new kind `monitoring_area`. Forest staff work in divisions and ranges.
- API: `GET /api/districts/states`, `GET /api/districts?state=`, `GET /api/districts/:id`.

**A2. Planning**
- `planPolygon(polygon, tileKm = REGION_TILE_KM)`: lay a grid over the bounding box and keep tiles that overlap the polygon. Reuse or adapt the scanline / point-in-polygon code already used for WDPA.
- **Forest mask:**
  - Read WorldCover/IO coarsely for the whole district: a few requests at about 50–100 m/px, through the same Planetary Computer data API as `landcover.ts`.
  - Compute each tile's forest share and keep tiles at or above `AUTOPILOT_MIN_FOREST` (default 0.25).
- `POST /api/autopilot/plan` returns `{totalTiles, forestTiles, areaKm2, estMinutes}`.
  - Estimate the time from the screen throughput already measured in the store.
  - Cap the run at `AUTOPILOT_MAX_TILES` (default 1500).

**A3. Running**
- `POST /api/autopilot {districtId | geojson, name, keepWatching}`:
  - Creates a region of `kind: 'district'` with its polygon and tile subset.
  - Queues those tiles on the existing `region-tile-jobs` topic and reuses `processRegionTile`.
- **Promotions:**
  - Up to `AUTOPILOT_MAX_PROMOTIONS` (default 25), highest tile loss first.
  - Promoted tiles become normal watches tagged `{autopilotId, district}`, so they get every existing feature: full report, legal check, PDF, alerts, ranger desk.
  - Alert text: "Found by Autopilot in <district>".
- **Progress:** sent over the existing live stream. `GET /api/autopilot/:id` returns status, counts and a compact tile list `{i, status, lossHa, watchId?}`.

**A4. Autopilot ON (trigger on each new image)**
- Add a scheduler task that runs every `AUTOPILOT_CHECK_MINUTES` (default 60). It:
  1. Runs a STAC search for `sentinel-2-l2a` images intersecting the district's bounding box, dated after `lastSeen`.
  2. For each new image, queues only the tiles under that image's footprint, with job ids `autopilot:<id>:<itemId>:<tile>` so a repeated delivery doesn't run twice.
  3. Stores the new `lastSeen`.
- Add a **Run now** button for a manual sweep.

**A5. UI**
- **Scan page:** an **Autopilot** button next to "Scan & add to watchlist" opens a popup with:
  - State → District (searchable), or "Use uploaded boundary"
  - a preview: outline on the map, total tiles, forest tiles, km², estimated time
  - **Start**, plus a **Keep watching (Autopilot ON)** toggle
- **Autopilot view (new route):**
  - The district outline and tile grid, coloured by status: queued grey · clear green · suspected amber · flagged red · no data hatched.
  - Live counters and ETA.
  - Flagged tiles listed by priority; each opens the existing result view.
  - A badge: "Autopilot ON · last image <date> · next check in N min".
- **Watchlist and Dashboard:** show Autopilot districts as cards.
- **Header width:** keep an eye on it. CLAUDE.md already records tabs overflowing; use a "More" menu if needed.

**A6. Only if the district run is too slow**
- Screen coarse first: 5.12 km super-tiles at 40 m/px, then split only the super-tiles that show candidate loss.

**Acceptance**
- Picking a district shows the plan in under 5 s.
- Start: tiles change colour live, and flagged tiles open the same full report as point scans.
- With Autopilot ON, a faked STAC response containing one new image re-screens exactly the tiles under its footprint (test).
- Point scans and rectangle region scans are unchanged. All tests pass.

**Tests:**
- `planPolygon`: inside/outside, forest filter, caps
- the STAC new-image diff and idempotent job ids
- API validation
- a UI smoke test

**Performance:** the README measured 12 tiles in 17 s with 4 workers. Check early whether Planetary Computer throttles you, make concurrency configurable, and run the demo district once before judging so it's cached.

---

## 5. Workstream B: 3D forest simulator
**Goal:** a 3D forest where you can cut trees. Each "satellite pass" turns the forest state into synthetic Sentinel-2/Sentinel-1 data and runs it through the **real** pipeline via `PipelineDeps`. It takes the same code path as a real scan; tell the judges exactly that. If the result is critical, the existing alert channels send the SMS, Telegram message and voice call, labelled [SIMULATION].

**B0. Shared world model** (`backend/sim/model.ts`, dependency-free, importable from `src/`)
- **Grid:** 128 × 128 cells of 10 m, one 1.28 km tile (the same as `BAND_SIZE_PX`).
- **Cover types:** `FOREST, FELLED, BARE, PIT_WATER, BURNED, ROAD, GRASS`.
- **State arrays:**
  - `cover: Uint8Array`
  - `canopy: Uint8Array` (0–255)
  - `changedDay: Int16Array`
- **Events:** `{day, tool, cells: Uint32Array}`, serialised as base64 for the API.
- **API contract:** put the request/response types here first, so B2 can build against them straight away.

**B1. Simulator backend (`backend/sim/`)**
- **`synth.ts`:**
  - `synthBands(world, day, opts): BandStack`:
    - reflectance per cover type, mixed by canopy
    - seeded noise
    - light blur for mixed pixels
    - optional cloud blobs (`valid = 0`) for a cloudy pass
  - **Starting reflectances** (typical values; tune these, never `THRESHOLDS`):

    | Cover | B04 | B08 | B11 | B12 |
    |---|---|---|---|---|
    | forest | ≈0.03 | ≈0.33 | ≈0.15 | ≈0.07 |
    | bare / mine | ≈0.20 | ≈0.25 | ≈0.33 | ≈0.28 |
    | burned | ≈0.06 | ≈0.10 | | ≈0.15 |
    | water | | ≈0.02 | ≈0.01 | |
    | road / built | ≈0.17 | ≈0.22 | ≈0.28 | |

  - **Unit test the transitions.** Each one must reach the intended class through `classifyPixel`:

    | From → to | Expected class |
    |---|---|
    | FOREST → FELLED | `vegetation_loss` |
    | → BARE | `bare_soil` |
    | → BURNED | `burned` |
    | → ROAD | `built_up` |
    | → PIT_WATER | `water` |
    | GRASS → FOREST | `regrowth` |

  - `synthTrueColor(bands)` returns a JPEG as base64 (`jpeg-js` is already a dependency).
  - `synthBackscatter(world, day)` returns a `Backscatter` with speckle. Cleared cells must lose more VH backscatter than `RADAR_THRESHOLDS` requires.
  - `synthNdviSeries(world, now)` returns 13 monthly points, evergreen-like, so the seasonal filter doesn't fire.
  - `synthLandcover(world0)` returns a `LandcoverReference` with no exclusions over the forest.
- **`session.ts`:**
  - A session holds `{id, aoi_id, name, coords, world0, events[], clockDay}`.
  - The state at any date is `world0` plus every event up to that day.
  - **Location:** taken from `SIM_LAT`/`SIM_LNG`. The whole tile must sit inside a real protected area (pick one outside Karnataka). When a session is created, call the real protected-area lookup and return the protected area's name.
- **`deps.ts`.** `buildSimDeps(session, real)`:
  - **Imagery deps:** `fetchTimeseries`, `fetchBands`, `fetchRecentPair`, `fetchRadar`, `fetchLandcover` and `fetchNdviSeries` answer each time window with the world as it was on that window's date:

    | Window | World state |
    |---|---|
    | T-365, T-60, T-30, PREVIOUS | before the cut |
    | LATEST, T0 | after the cut |

    Scene ids look like `sim-<session>-<day>`.
  - **`detect`** returns `[]` ("YOLO not run on simulated imagery").
  - **Real deps:** `context` (protected areas, uploaded boundaries, ISRO, OSM, terrain), `fetchBiomass`, `afterScan`, `store` and `onProgress` are the **real** ones. Refactor the deps construction in `server.ts` into a small reusable factory instead of copy-pasting it.
  - **`now`** is the sim clock.
- **Routes** (mounted only when `SIM_ENABLED=true`):
  - `POST /api/sim/sessions {name?, lat?, lng?}` creates a session and a watch named `SIM · <name>`.
  - `POST /api/sim/sessions/:id/events {tool, cells, day?}`
  - `POST /api/sim/sessions/:id/pass {cloudy?}`:
    - moves the clock forward 5 days
    - runs `processMonitoringJob` with the sim deps
    - returns a summary of the scan record; progress goes out on the existing live stream
  - `GET /api/sim/sessions/:id/scene/:day.jpg` returns "what the satellite saw".
  - `POST /api/sim/sessions/:id/reset`
- **Alerts from sim records:**
  - carry `simulation: true`
  - go through the existing notifier, so SMS, Telegram and voice all fire with the `[SIMULATION]` prefix
  - stay out of accuracy stats (add tests)

**B2. 3D front end (`src/sim/`, lazy-loaded route `#/sim`, opened from a "Simulator" entry)**
- **Libraries:** `three`, `@react-three/fiber@9` (the version that pairs with React 19), `@react-three/drei`. Lazy-load the route so the main bundle doesn't grow.
- **Scene:**
  - a 1.28 km ground plane with gentle relief, using the tile's synthetic (later, real) true-colour image as its texture
  - trees as `InstancedMesh` (trunk + crown, a few variants, one per forest cell with some jitter)
  - sky, fog and sun
  - **Performance:** target 60 fps on a laptop, and update only the instances that changed.
- **Camera:** orbit / bird's-eye view, plus an optional walk mode (pointer lock, WASD).
- **Tools** (toolbar + hotkeys). Each one raycasts to the ground to find the cell:

  | Tool | Interaction | Result |
  |---|---|---|
  | Chainsaw | click a tree | it falls and leaves a stump |
  | Clear-fell brush | drag, radius 20–80 m | cells cleared |
  | Mining | paint | a pit that turns to water after some days |
  | Fire | paint | burned cells |
  | Road | drag a line | road cells |

- **HUD:**
  - canopy lost in hectares, by type
  - whether the cut is inside the protected area
  - sim day
  - buttons: **Satellite pass**, **Cloudy (monsoon)**, **Reset**
- **Pass flow:**
  1. A satellite crosses the sky and a scan line sweeps the ground (2–3 s) while the API runs.
  2. The pipeline stages stream in from the live stream.
  3. A result card shows priority, drivers, legal verdict, evidence score, CO₂ and "Alert sent: Telegram · SMS · Voice".
  4. A side panel shows the before/after synthetic images and the change map.
- **Sound:** chainsaw and falling-tree sounds via WebAudio, with a mute toggle.
- **Stretch** (in order, only if time allows):
  1. **Seed the forest from the real tile:** NDVI ≥ 0.45 becomes forest, and the real true-colour image becomes the ground texture.
  2. **Cloudy pass:** optical data comes back as "no data" and radar raises the alert on its own.
  3. **Scattered single-tree cuts below 0.3 ha:** the HUD shows "below detection limit — no alert".

**Acceptance**
- **Main flow:**
  - Clear-fell about 1–2 ha inside the protected tile, then run a pass.
  - Priority: critical (high at the very least).
  - Driver: logging / vegetation loss.
  - Legal verdict: "likely illegal".
  - At least 2 independent signals.
  - A `[SIMULATION]` SMS + Telegram + voice alert reaches the demo phones and appears live on the dashboard and the ranger app.
- **Other tools:**

  | Tool | Expected result |
  |---|---|
  | Mining | bare soil / mining |
  | Fire | burned / fire |
  | Road | built-up / industrial |

- Sim alerts are never counted in accuracy. All tests pass.

**Tests:**
- the synth transition table through `classifyPixel` and `analyzeLandChange`
- the radar drop
- the window-state logic in `buildSimDeps`
- `processMonitoringJob` with sim deps + a fake context, giving the expected priority and drivers
- alert labelling
- API validation

---

## 6. Workstream C: Airplane-mode message transfer (phone to phone)
**Goal:** alerts and field checks travel between phones with no network at all, phone in airplane mode, using animated QR codes. They sync when either phone gets signal, and tampering is detected.

**Reuse what exists:**
- the `qrcode` package
- the offline PWA (`sw.js`, IndexedDB via `kv.ts`)
- the outbox and `flushOutbox` (`outbox.ts`)
- the airplane-mode detection in `live.ts`
- `canonicalJson` / `sha256` from `backend/evidence.ts`, moved or copied into a dependency-free shared file if the phone needs it

**C1. Packet format** (`mobile-app/src/lib/transfer.ts`; dependency-free so the server uses the same format)
- **Envelope:** `{v:1, kind:'alert'|'check', id, from, createdAt, payload, fingerprint, sig?}`.
  - `fingerprint` is the SHA-256 of the canonical JSON of `payload`.
  - `sig` is the device signature from C4.
- **Alert payloads:** alert facts plus small before/after thumbnails (about 240 px, ≤ 12 KB each).
- **Check payloads:** `{alertId, verdict, note, lat, lng, accuracy, at, photoThumb (≤ 12 KB JPEG)}`.
- **Frames:** encode as base64url and split into frames of at most 700 characters, `VR1:<id8>:<i>/<n>:<data>`.
  - The receiver collects frames until it has them all.
  - Duplicates and missed frames are fine because the sender keeps looping.

**C2. Phone UI**
- **Pass on (QR)** on any alert or pending check:
  - a full-screen animated QR (`qrcode`, error correction M, 5–8 frames per second, looping)
  - "frame i/n" and a "turn brightness up" hint
- **Receive (QR):**
  - rear camera via `getUserMedia`
  - a QR decoder bundled locally (`jsqr` or `qr-scanner`, no CDN)
  - a progress bar, and a vibration when complete
- **After receiving:**
  - an alert is added to the alert list with a "via airplane transfer" badge
  - a check goes into a relay outbox: "Will upload when signal returns"
- Works fully offline once the PWA has been opened online once. The camera needs HTTPS (use the cloudflared tunnel from the README).

**C3. Server**
- `POST /api/field/transfer {envelope}`:
  - Recomputes the fingerprint and checks `sig` if present.
  - Rejects replays (id already seen, tracked in Redis) and checks that the time and GPS are sane (distance from the alert).
  - Records the check through the existing verification flow, with `relayedBy`, `hops` and `integrity`.
  - Pushes a live event.
- **Dashboard / ranger desk** shows one of:
  - "Verified on ground ✓ · relayed via <device> · intact"
  - "Rejected ✗ — altered in transit"
- The phone flushes relayed items as soon as it comes back online (reuse the `flushOutbox` pattern).
- **Demo-only officer toggle:** "corrupt one byte before upload", to show the rejection live.

**C4. Device signature (do last, keep simple)**
- On first start, the phone creates an ECDSA P-256 key pair with WebCrypto. The private key is non-extractable and stored in IndexedDB.
- When online and signed in, it registers the public key with `POST /api/field/devices`.
- Envelopes are signed. The server verifies the signature against the registered key, so "tampered" means a failed signature, not just a changed hash.

**Acceptance**
- Phone A (airplane mode) receives an alert from Phone B by QR, opens it and files a check with a photo.
- Phone B receives the check by QR, comes online, and the dashboard shows "Verified ✓ via airplane transfer" within seconds.
- A corrupted packet is rejected and shown as tampered.
- Missing or duplicate frames are tolerated. The existing outbox flow is unchanged.

**Tests:**
- chunking and reassembly with shuffled, missing and duplicate frames
- fingerprint and signature verification
- the server rejects tampered, replayed and unknown-device packets
- flushing on reconnect

---

## 7. Integration, timeline, cut list
**Merge order:** C → A → B1 → B2, fewest conflicts first.

**Integration points:**
- route and nav entries
- mounting the new routers in `backend/app.ts`
- the deps factory in `server.ts`
- `AlertEvent.simulation`

**Suggested timeline** (adjust to the real round times):

| When | What |
|---|---|
| 13:30–14:00 | Branches, env (`SIM_ENABLED`, a demo-only Telegram chat and demo phone numbers), everyone reads this plan |
| 14:00–19:00 | First working version of each workstream |
| 19:00–20:00 | First merge and smoke test; show what works at Round 2 |
| 20:00–02:00 | Polish and stretch items |
| 02:00–04:00 | Full demo run ×3, fixes, pre-run Autopilot on the demo district, record a backup video |
| 04:00 → | Feature freeze, fixes only, sleep in shifts |

**Cut list if behind** (drop from the top):
1. walk mode
2. mining and road tools
3. seeding from the real tile
4. the cloudy pass
5. device signatures (keep the fingerprint)
6. coarse-to-fine screening

**Before the demo:**
- [ ] Run a normal scan at `SIM_LAT`/`SIM_LNG`: it must report a protected area, and it warms the cache.
- [ ] Pre-run Autopilot on the demo district.
- [ ] If you're on a Twilio trial, verify the demo phone numbers. Calls to Indian numbers must come from a non-Indian Twilio number.
- [ ] Install the PWA on both phones over HTTPS and open it once online.
- [ ] Test the airplane transfer end to end with both phones.
- [ ] Laptops on a phone hotspot, not the venue Wi-Fi.
- [ ] Simulator full-screen on the projector, and let a judge do the cutting.
- [ ] Dashboard on the second laptop.
- [ ] Backup video ready.

---

## 8. Kickoff prompts (paste into Claude Code)

**Common start (put this first in every session):**
```text
You are working on VanRakshak. Read CLAUDE.md, README.md and HACKATHON_PLAN.md fully, then the files listed in section 2 of the plan. Follow the ground rules in section 3. We are adding only the three features in this plan; do not rebuild things that already exist.

Start in plan mode: write a step-by-step plan for your workstream (files to create or change, tests to add, integration points) and show it to me before coding. Then implement step by step: tests first, `npm run lint` and `npm test` green, and a commit with a clear message after each step. If the plan conflicts with the real code, trust the code, tell me, and adapt. Update README, .env.example and the CLAUDE.md Error Log as you go.
```

**A — Autopilot:**
```text
You own Workstream A (section 4 of HACKATHON_PLAN.md). Order: A2 planning core with tests → A1 district boundaries → A3 running through the existing region tiles → A5 UI (Autopilot button and popup on the Scan page, Autopilot view) → A4 new-image trigger. A6 only if the district run is too slow.
```

**B1 — Simulator backend:**
```text
You own Workstream B1 (sections 5-B0 and 5-B1 of HACKATHON_PLAN.md). Order: B0 shared model and API contract (commit this first so B2 can start) → synth.ts with the transition-table tests → sessions → buildSimDeps plus the deps-factory refactor in server.ts → routes → [SIMULATION] alert labelling through the existing channels.
```

**B2 — Simulator 3D:**
```text
You own Workstream B2 (section 5-B2 of HACKATHON_PLAN.md). Build against the API contract in backend/sim/model.ts and mock the API until B1 is merged. Order: lazy #/sim route + scene + instanced trees → tools and cell mapping → HUD and pass flow → result panel and before/after images → sound and polish → stretch items only when I say so. Check the frame rate and test the layout at 1440 px and 390 px.
```

**C — Airplane-mode transfer:**
```text
You own Workstream C (section 6 of HACKATHON_PLAN.md). Reuse the qrcode package, kv.ts, outbox.ts, live.ts and the evidence fingerprint helpers. Order: C1 packet format and chunking with tests → C2 phone UI (pass on / receive by QR) → C3 server endpoint and dashboard status → C4 device signature last. Test on a real Android phone and an iPhone over HTTPS.
```

**Integration (one person, after merges):**
```text
Merge the feature branches in the order in section 7 of HACKATHON_PLAN.md, resolve conflicts at the named integration points, then run `npm run lint`, `npm test` and `npm run start:prod`. Walk through the demo in section 1 step by step and fix whatever breaks.
```
