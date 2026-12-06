# VanRakshak

**Satellite forest-loss monitoring for India, built so rangers get a precise, prioritised alert instead of a monthly report.**

Illegal logging, mining and encroachment happen in places nobody is watching. India's official forest survey (ISFR) is published every two years; by the time it shows a clearing, the forest is gone. VanRakshak watches the places you pick and re-checks them each time a new Sentinel-2 image arrives, which is roughly every 5 days. It tells you **what changed, what probably caused it, whether it is inside a protected area, and how urgent it is**.

No subscription. Everything runs on free, public data.

---

## What it does

For any coordinate (one click on the map), VanRakshak:

1. **Fetches imagery.** It pulls the clearest Sentinel-2 image (10 m) from four windows: now, 30 days ago, 60 days ago and one year ago. Clouds are checked pixel by pixel on the exact 1.28 km tile.
2. **Measures real change.** It compares the image with the same season last year using spectral indices (NDVI, NBR, MNDWI, NDBI, BSI). Each changed pixel is classified as **canopy loss, new built-up / industrial, bare soil / mining, new water, burned, or regrowth**.
3. **Runs YOLOv11 segmentation.** This uses the Roboflow deforestation model on every clear image. YOLO *growth* is used as independent corroboration. The YOLO total is not used as "loss", because the model outlines all cleared land in view, including old clearings.
4. **Adds context.**
   - **ISRO Bhuvan**: state and official land use / land cover.
   - **UNEP-WCMC WDPA**: national parks, tiger reserves, reserve forests, World Heritage Sites.
   - **OpenStreetMap**: mapped mines, quarries, industry.
   - **NASA FIRMS**: active fires.
   - **Open-Meteo**: slope and rainfall.
5. **Infers the likely driver**: logging, mining expansion, industrialisation / construction, fire, or encroachment. Each driver comes with a confidence level and the evidence behind it.
6. **Scores priority**:
   - Critical: inside a strictly protected area.
   - High, medium or low otherwise.
   - It also estimates **CO₂ released** (ISFR 2021 carbon stock, shown as an upper bound) and a **flood/landslide risk** for villages downhill.
7. **Keeps watching.** Every area goes on a watchlist that is re-scanned automatically. When loss grows more than 5% over the last scan, a mine or industry expands, or a fire appears, one alert goes out on **Telegram, WhatsApp or SMS** with before/after images. Each event is alerted only once.

### Alerts in local languages, including voice calls

Field staff often don't read English, and many carry basic phones. Alerts can go out in **Hindi or Kannada** as well as English:

- **Text alerts** (Telegram, WhatsApp, SMS) are written in the chosen language. The English title is kept on the last line so the message can be forwarded to headquarters.
- **Voice calls.** Twilio rings every number in `ALERT_VOICE_TO` and reads the alert aloud **twice**: severity, what happened, area in hectares and coordinates. Voices are Google's `hi-IN`, `kn-IN` and `en-IN`. A call needs no smartphone and no reading. By default only *high* and *critical* alerts ring a phone.
- **Language per channel.** Set `ALERT_LANGUAGE`, and override it per channel with `ALERT_LANGUAGE_VOICE`, `_SMS`, `_WHATSAPP` or `_TELEGRAM`. For example, rangers can get Kannada calls while HQ gets English Telegram.
- **Test button.** *Dashboard → Latest alerts → Send test alert* sends a sample labelled TEST in any language to every configured channel.
- **Review the wording.** `GET /api/alerts/preview?lang=kn` shows every alert template and voice script in one language for a native speaker to check.

Place names stay in Latin script; numbers and dates use Western digits.

### Catching clearing while it's happening

A crew can clear a hectare in two days and leave. Comparing with last year alone is too slow, so every scan also does the following:

- **Pass-to-pass change.** The two newest clear Sentinel-2 passes, usually 5–15 days apart, are compared pixel by pixel. Isolated pixels are ignored. If the whole tile shifted in brightness (haze or smoke), the pair is rejected. Fresh loss of 0.3 ha or more makes the area **high** priority and raises a `recent_clearing` alert.
- **Sentinel-1 radar.** Radar sees through cloud and works at night, with a pass every ~12 days. Canopy that is cut loses ≥ 3 dB of VH backscatter compared with earlier passes on the same orbit.
  - Under monsoon cloud, radar raises the alert on its own.
  - When optical imagery is clear, radar is shown as corroboration only, so one clearing gives one alert.
- **Legal check.** Every changed pixel is placed against boundaries:
  - protected areas from WDPA, added automatically;
  - mining leases, approved forest diversions, reserved forest and no-go zones that officers upload (GeoJSON/KML) or draw on the map.

  The verdict is one of:
  - **likely illegal**: clearing in a restricted zone, or within 300 m outside a lease;
  - **likely permitted**: clearing inside a lease or approved diversion;
  - **permit unknown**: clearing outside every boundary on file. If ISRO records the land as forest, the report points to Forest (Conservation) Act approval on PARIVESH.

  "Likely illegal" makes the area at least high priority. Clearing that is permitted stays at medium priority.
- **Region scans.** Draw a rectangle of up to 64 tiles (~105 km²). It is split into 1.28 km tiles, and Kafka fans them out over a 4-partition topic to parallel workers. In testing, 12 tiles over the Sandur belt were screened in 17 s. Any tile that lost more than 1 ha gets a full scan automatically and joins the watchlist.

- **Accuracy filters and an evidence score.** Pixels that both ESA WorldCover and Esri/IO land cover call cropland or built-up are excluded (harvests are not deforestation). A 13-month NDVI profile flags deciduous forest, so leaf-off browning is not reported as loss. Every scan gets a 0–95 evidence score from independent signals (year-over-year spectral change, pass-to-pass change, radar, YOLO, FIRMS, a repeat on the previous scan). Alerts need two signals, or one signal with a score of at least `MIN_ALERT_CONFIDENCE`.
- **Measured accuracy.** Officers mark each alert *confirmed*, *false alarm* or *unsure* after a field visit. The Accuracy tab computes precision from those verdicts and recall from confirmed citizen reports inside watched areas.
- **Local carbon.** CO₂ uses the Harmonized Global Biomass map sampled in the tile, not a national average, whenever it is available.

The app also has:
- a **dashboard**, updated live over Server-Sent Events: KPIs with trends, tracked loss over 30/60/90 days, alerts per day by severity, causes, confidence trend, a live activity feed, an alert map and totals by state;
- a **System tab**: median and p95 scan time, time per pipeline stage, throughput, Kafka consumer lag per topic, shared-cache hit rates and Redis status;
- a **Ranger desk** (officers): every open alert, most urgent first, with "On my way", directions and field verdicts; overdue timers, median response time, a map of where to go, citizen reports to check and team activity;
- **Telegram that rangers can answer**: every alert carries ✅ Confirmed / ❌ False alarm / ❔ Unsure / 🚶 On my way buttons and a map pin. Presses are recorded and pushed live to the dashboards. The bot also answers `/status`, `/alerts`, `/today` and `/scan lat, lng`, posts new citizen reports, and **escalates** urgent alerts nobody answers within 30 min (senior group + voice call);
- **citizen accounts ("My reports")**: sign up with a mobile number or email, file reports, follow each one (received → sent to officers → checked in the field → outcome) and download a receipt;
- **officer-grade PDF reports**: summary box, annotated imagery (scale bar, north arrow, corner coordinates), the Acts and sections that may apply, sign-off blocks and an **evidence-integrity seal**: a SHA-256 fingerprint registered in Redis, with a QR code that opens `/#/evidence/<ref>` to prove the printout is genuine;
- **live forest-fire hotspots** (NOAA-20 VIIRS, last 24 h) on the Scan page, with cropland fires filtered out by land cover;
- a **PDF report** for each area;
- **citizen reports**: geotagged photo upload, with GPS read from the photo, linked to nearby watched areas.

### Ranger phone app (`/mobile-app/`)

Rangers install a phone app (a PWA, so no app store). An officer can send a spot from *Dashboard → Field phones*, and every connected phone buzzes in about a second. Detected alerts arrive the same way.

- **Live:** the website button publishes a `field_check` alert to Kafka. The notifier deduplicates it in Redis and sends Telegram/SMS if configured. Redis pub/sub then pushes it to every phone over `/api/stream`.
- **On the phone:** a banner, alarm sound, vibration and a system notification. Each alert shows GPS distance and a compass arrow to the spot, Google Maps / offline map-app links, and the before/after satellite images.
- **Offline:** the app opens with no signal from its service-worker cache. Alerts and images are kept in IndexedDB. Field checks (verdict, note, GPS position) wait in an outbox and are sent on their own when signal returns. The server stores how far from the spot each check was made.
- **SMS opens the alert offline:** with `PUBLIC_URL` set, every SMS carries a link (`/mobile-app/#a=…`) with the alert packed into it. Tapping it with mobile data off opens the alert in the phone app from the phone's cache, with compass, distance and map links. The app must have been opened once with signal. Pictures and full details load when the phone is back online.
- **Airplane mode (no network at all), hidden unless `QR_TRANSFER_ENABLED=true`:** any alert, or a field check waiting for signal, can be passed to another phone as an animated QR code (**Pass on (QR)** → **Receive** on the other phone).
  - The packet carries a SHA-256 fingerprint of its contents. The phone refuses one that was altered, and the server re-checks it independently.
  - A received check waits on that phone and is uploaded by whichever phone gets signal first (`POST /api/field/transfer`). Replays are rejected.
  - The server also refuses a check that cannot be true:
    - timed in the future, before its alert, or more than 30 days ago;
    - a GPS position that isn't a real place, or more than 50 km from the spot.
  - Refused packets show on the ranger desk and the dashboard as "Rejected ✗ — altered in transit" (or the reason).
  - For a live demo, the **Receive** screen has a switch, "corrupt one byte before upload".
  - **Photos:** a check can carry one photo of the spot, shrunk to about 7 KB. A passed-on alert can add 128 px before/after satellite thumbnails.
  - **Signatures:** each phone makes an ECDSA P-256 key. The private key is non-extractable and stays in IndexedDB. The phone registers the public key while an officer is signed in (`POST /api/field/devices`) and signs the checks it seals.
    - A signed packet from an unknown phone, or with a bad signature, is refused.
    - Phones on plain `http://` have no WebCrypto, so their checks go unsigned; set `TRANSFER_REQUIRE_SIGNATURE=true` to refuse those.
  - The dashboard shows a relayed check as "relayed via … · intact · signed by …".
  - The camera needs the HTTPS link (cloudflared).
- **On a phone:** same Wi-Fi → scan the QR code on the dashboard. For GPS, notifications and install, use HTTPS: `cloudflared tunnel --url http://localhost:3000` and set `PUBLIC_URL` to the tunnel address.

Plan, phases and how it was verified: [`mobile-app/IMPLEMENTATION_PLAN.md`](mobile-app/IMPLEMENTATION_PLAN.md).

### Night watch: the poaching risk map (`#/app/nightwatch`, officers only)

Satellites can't see a hunter, but they can show where poachers are likely to camp. Night watch scores every 30 m cell of a forest with four rules, and every evening sends the riskiest 1 % to the rangers.

- **Add a forest once:** click a national park or sanctuary (outline from WDPA), draw a box, or press **Use my location** and map 10 × 10 km around you. Big areas are split into 10 × 10 km parts, mapped one at a time by a Kafka worker (about 15–30 s each), and mapped again every month.
- **Layers (all free):** Copernicus DEM 30 m (valleys, gullies, flat pockets below steep ground; streams traced downhill), Sentinel-2 (canopy from NDVI, open water from NDWI, clearest scene of the last 90 days), ESA WorldCover (natural land, trees, where fields and villages start), OpenStreetMap (roads, tracks, villages; optional, Overpass is often busy).
- **Points per cell:** gully or low ground +30 · within 300 m of a stream or water +30 · under 70 %+ canopy (trees only) +20 · within 3 km of the forest edge, a road or a village +20. Fields, villages, water and rock are not scored. The points are rules, not a measured probability (there is no patrol history to measure one against).
- **Tonight's list:** the top 1 % of each forest's cells, grouped into spots with one coordinate each. Ties go to cells near an alert, then 100–500 m from water and 2–5 km from access (the blueprint's camp ranges), then denser canopy. At 18:00 IST it goes to the VanRakshak Telegram group: the top 10 spots with map links, and every spot in a CSV. The dashboard sorts spots nearest to you first, and the phone shows distance and direction from your GPS, offline too.
- **Alerts:** a NASA FIRMS heat signature at night, on its own (not a spreading fire), within 500 m of a top-1 % cell (checked hourly); a Sentinel-1 radar drop of 3 dB or more since the previous pass of the same orbit, within 100 m of a top-1 % cell (each new pass). Kafka carries them, Redis makes sure each is sent once, and the VanRakshak group gets them at once (3 tries, then every 10 min for 2 h, marked "Sent late").
- **Privacy:** every Night watch route needs the officer sign-in (the heat map picture and the CSV too). Nothing goes on the public alert feed, the live stream, citizen reports or the chat assistant. Telegram posts go to the VanRakshak group (no separate group, by choice).

### Demo locations (in the app)

| Place | What it shows |
|---|---|
| Sandur iron-ore belt, Karnataka | Mining expansion: high priority, OSM iron-ore mine, ISRO forest / scrub |
| Kudremukh, Western Ghats | Inside a reserve forest and the Western Ghats World Heritage Site; no loss → low |
| Kodagu, Western Ghats | Coffee/forest mosaic; YOLO noise shown as *unconfirmed* rather than alerted |

### Forest simulator (`SIM_ENABLED=true`, labelled SIMULATION)

The simulator is a 3D forest standing for one real 1.28 km tile inside a real protected area. By default that's Silent Valley, Kerala, inside the Western Ghats World Heritage Site. You cut trees, then trigger a satellite pass.

- **Only the imagery is simulated.** The forest becomes synthetic Sentinel-2 bands and Sentinel-1 backscatter for every date the pipeline asks for:
  - before the cut: the year-ago baseline, T-60, T-30 and the previous pass;
  - after the cut: T0 and the latest pass.
- **It goes through the same `processMonitoringJob` as a real scan.** Everything that judges the imagery is real:
  - the spectral and radar rules (thresholds untouched);
  - the WDPA protected-area polygons;
  - the legal check;
  - priority and confidence;
  - alert evaluation and the notifier.
- **Expected result.** Clear-felling about 1.6 ha gives:
  - priority **critical**;
  - legal verdict **likely illegal**;
  - confirmation by year-over-year change plus pass-to-pass change;
  - an alert on Telegram/SMS/voice prefixed **[SIMULATION]** in en/hi/kn.
- **How simulated areas are kept apart:**
  - their watches are named `SIM · …`;
  - real rescans, escalation calls, accuracy and dashboard totals skip them;
  - YOLO is not run on synthetic pictures.
- **Tools** (keys 1–6):

  | Tool | What it does | What the pipeline reports |
  |---|---|---|
  | Look | turns and zooms the view | — |
  | Chainsaw | fells one tree, which falls and leaves a stump | below the 10 m detection limit (no alert) |
  | Clear-fell | brush 20–80 m | logging |
  | Mining | paints an open-cast pit | excavation; after ~15 days the pit floods and reads as new water |
  | Fire | paints a burn | fire scar |
  | Road | cuts a 20 m strip | new built-up surface |

  Other keys:

  | Key | Does |
  |---|---|
  | **P** | runs a satellite pass |
  | **[** **]** | change the brush size |
  | **V** | walk among the trees at eye level (WASD, Shift to run, Esc to fly back) |
  | **M** | mute or unmute |
  | **F** | show the frame rate |

  Sounds are synthesised with WebAudio, so there are no audio files and they work offline. Resolution drops by itself on a slow laptop.
- **Real forest.** A new session is seeded from the tile's newest clear Sentinel-2 image:
  - cells with NDVI of at least 0.45 become trees, so real rivers, roads and clearings show up;
  - the real true-colour picture becomes the ground;
  - if Planetary Computer is slow, the synthetic forest is used instead.
- **Cloudy (monsoon) pass.** Clouds hide the forest from Sentinel-2, so there is no clear optical image or pass-to-pass pair. Sentinel-1 radar sees the clearing through the cloud and raises the alert on its own.
- **Below the detection limit.** A few scattered trees (well under 0.3 ha) raise no alert, and the result card explains why. This is the honest limit of 10 m imagery.
- **Resetting** starts a fresh session, so a repeat demo alerts again.
- **Code:** [`backend/sim/`](backend/sim/).

---

## Architecture

```
Browser (React + Leaflet)
   │  POST /api/monitor            GET /api/history/:id (polls until done/failed)
   ▼
Express API ──► Redis: watchlist (watch:<id>, GEO aois), status area:<id>
   │
   └──► Kafka  area-monitoring-requests  (key = aoi_id)
              │
              ▼
        Scan worker (group canopywatch-workers)
          · job claimed once in Redis (SET NX), because Kafka is at-least-once
          · heartbeats during the 30–60 s scan
          · Sentinel-2 (Planetary Computer) → YOLOv11 (Roboflow) → spectral change
          · pass-to-pass change (two newest clear passes) · Sentinel-1 radar change
          · ISRO Bhuvan · WDPA · OSM · FIRMS · Open-Meteo (each with a timeout)
          · legal check: changed pixels vs WDPA + uploaded lease / diversion / no-go boundaries
          · priority, drivers, carbon, risk → Redis area:<id>, history:<id>
          · compare with user:<uid>:area:<id>:sq_km → events
              │
              ▼
        Kafka  deforestation-events / fire-events
              │
              ▼
        Notifier (group canopywatch-notifier)
          · dedup in Redis: alert:dedup:<key> SET NX EX 30 days
          · Telegram (photos) · Twilio WhatsApp / SMS

Scheduler: re-queues every watched area every RESCAN_INTERVAL_HOURS,
           checks FIRMS fires every FIRE_CHECK_MINUTES.

Region scan: POST /api/regions → N tile jobs on region-tile-jobs (4 partitions)
          → region workers (4 in parallel): year-over-year screen per tile
          → tile loss ≥ 1 ha → new watch + job on area-monitoring-requests (full scan)
```

Live updates: every write publishes to the Redis channel `canopywatch:live`. `GET /api/stream` relays it to browsers as Server-Sent Events, including the stage-by-stage progress of each scan.

Speed: satellite crops (immutable per scene) and slow context lookups are cached in Redis and shared by all workers. Cloud checks run in parallel batches. Overpass mirrors are raced in parallel. Optional context gets 8 s. A cold scan of a new area takes about 7–10 s, and a rescan about 1–2 s (YOLO excluded), down from 30–100 s.

Every external call has a timeout and fails soft. If one source is down (Overpass often is), the scan still finishes and lists that source under *source errors*. A scan never leaves the UI spinning: it always ends as `done` or `failed`.

### Why Sentinel-2 and not ISRO imagery?

ISRO's raw imagery (Resourcesat LISS-IV, Cartosat) needs an authenticated Bhuvan/NRSC account, and its public WMS returns HTTP 403 for raster tiles. VanRakshak therefore uses **ISRO Bhuvan for official Indian context**: state boundaries and the LULC map, queried live. Imagery comes from **ESA Sentinel-2**, which is free, global and refreshed every 5 days. With Bhuvan or NRSC credentials, LISS-IV could be added as another imagery source behind the same `fetchBands` interface.

---

## Getting started

```bash
docker compose up -d          # Redis + Kafka (Docker Desktop must be running)
npm install
cp .env.example .env          # set ROBOFLOW_API_KEY (required)
npm run dev                   # → http://localhost:3000  (ranger phone app: /mobile-app/)
npm run start:prod            # production build + server (stable for phone demos)
npm test                      # unit + API tests
npm run lint                  # type check
npm run smoke                 # live end-to-end check against the real satellite APIs
```

Wait about 10 s after `docker compose up` so Kafka is ready.

### Keys

| Variable | Needed for | Without it |
|---|---|---|
| `ROBOFLOW_API_KEY` | YOLO detection | Server refuses to start |
| `FIRMS_MAP_KEY` | Live fires ([free key](https://firms.modaps.eosdis.nasa.gov/api/map_key/)) | Fires shown as "off" |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Telegram alerts (@BotFather) | Alerts are logged and listed in the app only |
| `TWILIO_*`, `ALERT_SMS_TO`, `ALERT_WHATSAPP_TO` | SMS / WhatsApp alerts | Same as above |
| `ALERT_VOICE_TO` (+ Twilio keys, `TWILIO_VOICE_FROM`) | Voice-call alerts | No calls |
| `ALERT_LANGUAGE` (`en` / `hi` / `kn`) | Alert language | English |
| `PUBLIC_URL` | "Report:" link in alerts | No link in alerts |
| `TELEGRAM_ESCALATION_CHAT_ID` | Senior officers' group for escalations | Escalations go to the rangers' group |
| `OFFICER_PIN`, `AUTH_SECRET` | Officer sign-in: deleting, uploading boundaries, verifying alerts | Open mode: anyone can do these (a warning is logged) |
| `SIM_ENABLED`, `SIM_LAT`, `SIM_LNG` | Forest simulator (`/api/sim/*`, `#/sim`) and its tile | Simulator off |
| `AUTOPILOT_ENABLED`, `AUTOPILOT_MIN_FOREST`, `AUTOPILOT_MAX_TILES` | Autopilot (whole districts) | On by default; 25% forest, 1500 tiles |
| `RISKMAP_ENABLED`, `RISKMAP_BRIEF_TIME`, `RISKMAP_TZ_OFFSET_MIN`, `RISKMAP_TOP_SHARE`, `RISKMAP_REFRESH_DAYS`, `RISKMAP_MAX_PARTS`, `RISKMAP_MAX_FORESTS` | Night watch (poaching risk map); tonight's list and alerts go to the VanRakshak group (`TELEGRAM_CHAT_ID`) | On by default; top 1 % at 18:00 India time |

`/api/health` and the header of the app show which of these are active. See `.env.example` for the tuning options (`RESCAN_INTERVAL_HOURS`, `ALERT_GROWTH_PCT`, `MIN_PATCH_SQKM`, `CARBON_TC_PER_HA`, `KAFKA_TOPIC_PREFIX`).

---

## API

| Route | Purpose |
|---|---|
| `POST /api/monitor` `{coords, name?, userId?}` | Add to watchlist and queue a scan |
| `GET /api/history/:id` | Latest scan record (queued / processing / done / failed) |
| `GET /api/watches` · `DELETE /api/watches/:id` | Watchlist |
| `POST /api/watches/:id/rescan` · `GET /api/watches/:id/history` | Rescan now; past scans |
| `GET /api/alerts` · `GET /api/dashboard` · `GET /api/health` | Alerts, aggregates, status |
| `GET /api/alerts/preview?lang=kn` · `GET /api/alerts/languages` · `POST /api/alerts/test` `{lang?}` | Review translations; channel languages; send a test alert (once per 30 s) |
| `POST /api/regions` `{name, bounds:{south,west,north,east}}` · `GET /api/regions[/:id]` · `GET /api/regions/:id/tiles/:i/images` · `DELETE /api/regions/:id` | Region scans |
| `POST /api/boundaries` `{kind, name?, note?, text (GeoJSON/KML) \| geojson}` · `GET /api/boundaries` · `DELETE /api/boundaries/:id` | Leases, approved diversions, reserved forest, no-go zones |
| `POST /api/reports` (multipart, photo ≤ 8 MB) · `GET /api/reports` · `GET /api/reports/:id/photo` | Citizen reports |
| `POST /api/alerts/dispatch` `{aoi_id \| coords, severity?, note?, by?}` (officer) | Send a spot to the rangers' phones (via Kafka → notifier) |
| `GET /api/alerts/:id/images` · `GET /api/field/status` · `GET /api/stream?client=field` | Phone app: satellite crops for offline use; connected phones + URLs/QR; live stream |
| `GET /api/stream` | Server-Sent Events: scan progress, alerts, watches, reports, verifications |
| `POST /api/auth/login` `{pin}` · `GET /api/auth/me` | Officer sign-in (token in `Authorization: Bearer`) |
| `POST /api/alerts/:id/verify` · `POST /api/reports/:id/verify` `{verdict, note?}` | Field verification (officer) |
| `GET /api/accuracy` | Precision, recall, F1, weekly precision, pending checks |
| `GET /api/dashboard/series?days=30` · `GET /api/stats` | Dashboard time series; headline live stats |
| `GET /api/system` · `GET /api/hotspots` | Pipeline metrics, Kafka lag, cache; live VIIRS hotspots |
| `GET /api/ranger` · `POST /api/alerts/:id/ack` `{by}` | Ranger desk (officer); "on my way" |
| `POST /api/citizen/register` `{name, login, password}` · `POST /api/citizen/login` · `GET /api/citizen/me` | Citizen accounts (token in `X-Citizen-Token`) and their reports |
| `POST /api/evidence` `{kind: area\|report, id}` · `GET /api/evidence/:ref` | Register a PDF's fingerprint; check one (genuine / superseded / altered) |
| `GET /api/districts/states` · `GET /api/districts?state=&q=` · `GET /api/districts/:id` | Autopilot: bundled district boundaries |
| `POST /api/autopilot/plan` `{districtId}` · `POST /api/autopilot` `{districtId, keepWatching?}` (officer) · `GET /api/autopilot[/:id]` | Autopilot: plan a district, start a run, runs and progress |
| `PATCH /api/autopilot/:id` `{keepWatching}` · `POST /api/autopilot/:id/check` (officer) | Autopilot ON/OFF; "Run now" (look for new Sentinel-2 images at once) |
| `POST /api/autopilot[/plan]` `{boundaryId}` | Autopilot over an uploaded division or range (Boundaries → "Monitoring area"; never part of the legal check) |
| `POST /api/field/transfer` `{envelope, uploadedBy?}` (officer) | A field check relayed phone-to-phone by QR (airplane mode): fingerprint, device signature, time and GPS checked, replays rejected |
| `POST /api/field/devices` `{id, publicKey, label}` · `GET /api/field/devices` (officer) | Register a phone's public signing key (EC P-256 JWK); list registered phones |
| `POST /api/sim/sessions` · `…/:id/events` · `…/:id/pass` · `…/:id/reset` · `GET …/:id/scene/:day.jpg` | Forest simulator (`SIM_ENABLED`, officer) |
| `GET /api/riskmap` · `GET /api/riskmap/protected?lat&lng` (officer) | Night watch: forests, parts, tonight's spots, alerts (14 days); parks and sanctuaries at a point |
| `POST /api/riskmap/forests` `{bounds:{south,west,north,east}} \| {protectedArea:{id,lat,lng}}, name?, by?` · `POST …/:id/remap` · `DELETE …/:id` (officer) | Add a forest (its parts go to Kafka), map it again, remove it (kept in Postgres) |
| `GET /api/riskmap/parts/:id/heatmap.png` · `GET /api/riskmap/forests/:id/spots.csv` (officer) | One part's points as a picture; every spot of tonight's list |

---

## Credits

Open data and libraries added for HackBites (the rulebook asks us to tell the jury):

| What | Used for | Licence |
|---|---|---|
| [three.js](https://threejs.org), [React Three Fiber](https://github.com/pmndrs/react-three-fiber), [drei](https://github.com/pmndrs/drei) | 3D forest simulator | MIT |
| [postprocessing](https://github.com/pmndrs/postprocessing), [@react-three/postprocessing](https://github.com/pmndrs/react-postprocessing), [N8AO](https://github.com/N8python/n8ao) | Simulator ambient occlusion, glow, SMAA, filmic tone mapping | Zlib / MIT / ISC |
| [geoBoundaries](https://www.geoboundaries.org) IND ADM2, 2021 (source: [LGD](https://lgdirectory.gov.in) via Pathways Data) | Autopilot district outlines (`backend/data/districts/`, built by `scripts/build_districts.ts`) | ODbL 1.0 |
| geoBoundaries IND ADM1 (source: [DataMeet](https://github.com/datameet/maps)) | Assigning districts to states | CC BY 2.5 IN |
| [Natural Earth](https://www.naturalearthdata.com) 1:10m admin-0 countries, India's point of view, v5.1.2 | India's outline on the maps: everything outside India is dimmed, and places outside India are refused (`src/lib/india_border.ts`, built by `scripts/build_india_border.ts`) | Public domain |
| [ESA WorldCover](https://esa-worldcover.org) 2021 (via Microsoft Planetary Computer) | Autopilot forest mask; cropland filter | CC BY 4.0 |
| [jsQR](https://github.com/cozmo/jsQR) | Reading animated QR codes with the phone camera (bundled, works offline) | Apache 2.0 |

District boundaries are indicative. They're for choosing what to monitor, not for legal purposes.

The maps cover India only. You can't drag them away from India or zoom out past it. India's outline follows India's official map, including all of Jammu & Kashmir and Ladakh, simplified to about 1 km. It frames the map; it is not a survey boundary. A place within 5 km of the outline still counts as India.

---

## Honest limits

- **Cloud.** The Western Ghats are cloudy from June to September. A window with no clear optical image is reported as *no data*, never as "no loss". Sentinel-1 radar fills the gap, with lower confidence. A multi-scene cloud-free composite is the next step.
- **Legal verdicts** are only as complete as the boundaries on file. Lease and diversion maps have to be uploaded (they are not open data nationally). Treat a verdict as a lead for an officer, not a legal finding.
- **Selective logging** (single trees under a closed canopy) is still the hardest case for 10 m imagery.
- **Tile size.** The YOLO model works best on about 1.28 km tiles, so each watched point covers about 1.6 km².
- **Night watch points are a starting guess.** The four rules and their thresholds come from the predictive-risk blueprint, not from past finds. The elevation model is a surface model (in thick forest a large clearing can look like a dip), canopy % drops in the leaf-off season, VIIRS often misses small campfires, and radar only sees cleared patches of about half a hectare or more.
- **Estimates.** CO₂ uses local biomass where available (otherwise the India average) and assumes all lost pixels were forest, so treat it as an upper bound. Flood risk is an indicative heuristic, not a hydrological model.
- **Production gaps.**
  - Officer sign-in is a single shared PIN, not per-user accounts (officers type their name for the record).
  - The Telegram bot uses long polling, so run it on one server only (or set `TELEGRAM_BOT_POLL=false` on the others).
  - Redis is the store, so enable AOF persistence.
  - Kafka runs with one replica.
