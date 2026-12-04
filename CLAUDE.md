Title: Project Sentree

Inspired by: Rainforest Connection (Acoustic monitoring) and Microsoft (AI for Earth).
Problem Statement: Illegal logging often happen in vast, unmonitored areas. Authorities cannot be everywhere, and manual review of satellite or audio data is too slow for immediate intervention.
Proposed solution: Organizations utilize satellite imagery that automatically processes historical data in order to determine if an area is experiencing illegal logging. Users can enter multiple locations to monitor and setup alarms that automatically alerts them to abnormal and drastic changes to a forest cover.
How AI/Distributed Systems Help:
Kafka: Streams "event triggers" from remote satellite sensors to a central processing hub.
Redis: Manages "Deduplication"—ensuring that multiple sensors picking up the same sound don't trigger five different emergency alerts.
AI Justification: YOLO model that can identify areas of deforestation

System-Level Overview: Targeted Eco-Sentry
1. The User Interface & Request Layer (The Trigger)
Input: A web-based map where a user draws a bounding box (Polygon) or enters a coordinate.
Redis as a Registry: When a user submits an area, the coordinates and the user's ID are stored in Redis. This acts as your "Active Watchlist."
Kafka Role: A "Monitoring Request" is pushed to a Kafka topic (area-monitoring-requests). This decoupling allows the system to handle 1 or 1,000 users without the frontend hanging.
2. The Data Acquisition Worker (The Fetcher)
Function: A background worker consumes the request from Kafka. It calls the Google Maps Static API (or Google Earth Engine) to pull a "Time-Series" of images for that coordinate (e.g., T-0 days, T-30 days, T-60 days).
Challenge Solved: By fetching multiple historical timestamps immediately, you provide the context needed to distinguish between "cleared land" and "seasonal changes."
3. The AI Inference Pipeline (YOLOv11 + Logic)
Detection: YOLOv11 processes each image in the time series. It identifies "Deforestation Patches" as bounding boxes.
Classification: The model categorizes the detection (e.g., clear_cut, logging_road, or burned_area).
The "Growth" Logic: * The system compares the area (pixels/meters) of the detected boxes across the timestamps.
If $Area_{T0} > Area_{T-30} > Area_{T-60}$, the system flags it as Active Deforestation.
If the area is static or shrinking (regrowth), it is flagged as a Stable/Non-Threat zone.
4. The State Store (Redis)
Tracking Growth: Redis stores the calculated area of deforestation for every "Watchlist" item.
Example Key: user:123:area:amazon_sector_4:sq_km -> 14.5.
Alerting: If the AI's new calculation exceeds the value stored in Redis by a certain threshold (e.g., >5%), a "Deforestation Event" is triggered.

YOLO API to use: https://universe.roboflow.com/faizs-workspace-2oalr/deforestation-3-i45zc/model/1

You are a senior fullstack engineer currently building Sentree. You are tasked with building this project that connects a YOLO api, kafka, and redis. Before publishing each task, you must generate tests that validates the code is doing what it is intended to do.

When in doubt, switch to planning mode and refer to the project outline on this file before continuing to implement change. When you encounter an error, note it down on this file to ensure the same mistakes are not repeated.
## Error Log (do not repeat)
- 2026-12-03: UI stuck on "Monitoring Active" forever. Cause: `.env` still had placeholder `ROBOFLOW_API_KEY="your_roboflow_api_key_here"` → Roboflow returns HTTP 401 → worker throws inside Kafka `eachMessage` → kafkajs retries the message endlessly, offset never commits, `area:<aoi_id>` never written to Redis, frontend polls forever. Lessons: validate the API key at startup (reject the placeholder, not just empty), wrap the consumer callback in try/catch and write an error status to Redis so the UI can stop polling.
- 2026-12-03: `npm run dev` fails on Windows — `VAR=1 cmd` syntax is not supported by cmd.exe (npm's default script shell). Use `npx tsx server.ts` or a cross-platform env setter.
- 2026-12-03: Pipeline completes but areas are always [0,0,0]. Cause: `TARGET_DELTA_DEG` gives a ~30 m bbox, while MODIS/GOES pixels are 250 m–1 km, so GIBS returns a single solid-colour 512×512 JPEG (verified: 1 unique colour) and YOLO detects nothing. Even 11–44 km MODIS boxes over Sumatra are mostly cloud and too coarse for the Roboflow model. Lesson: check imagery resolution and cloud cover before sending images to YOLO. Use ≥10 m imagery (e.g. Sentinel-2 L2A filtered by cloud cover) and reject near-uniform images instead of scoring them as 0.
- 2026-12-03: UI spinner ("Monitoring Active") never stops even after the backend finishes. Cause: `src/App.tsx` sets `monitoring=true` on submit but never sets it back to false or clears the poll interval when `/api/history` returns data. Combined with solid-grey images and 0.00 km², a finished scan looks like it is still loading. Lesson: every polling loop needs a terminal state (done / failed / timeout) that stops the poll and resets the UI.
- 2026-12-03 (resolved): Imagery switched from NASA GIBS/MODIS to Sentinel-2 L2A via Planetary Computer (`backend/data_fetcher/sentinel_fetcher.ts`). Findings to remember: (a) the Roboflow model is a *segmentation* model — use `points` polygon area, not bbox; (b) it detects best on ~1.28 km tiles at 512 px and finds almost nothing at ≥5 km; (c) tile-level `eo:cloud_cover` is useless for a 1 km crop — use the SCL band on the crop; (d) haze that SCL doesn't flag still shrinks detections, so a single-pass area drop is not proof of regrowth.
- 2026-12-03: Worker/Kafka/UI now have terminal states: `processMonitoringJob` never throws (stores `failed`), the Kafka consumer swallows handler errors, and the UI stops polling on done/failed/3-min timeout. Keep it that way — never add an unguarded await inside `eachMessage`.
- 2026-12-03: Dev gotcha — ad-hoc tsx scripts outside the repo on Windows must import repo files as `file:///C:/...ts` URLs and use `.mts` for top-level await.
- 2026-12-04: Scans ran 2–4× and took 100 s+. Cause: a scan takes 30–60 s, longer than kafkajs' default 30 s session timeout; the broker evicted the worker mid-scan ("The coordinator is not aware of this member"), the offset was never committed and the job was redelivered. Fix: longer `sessionTimeout` + `heartbeat()` on an interval inside `eachMessage`, AND idempotent jobs (`jobId` claimed with Redis `SET NX` via `runJobOnce`). Lesson: Kafka is at-least-once — every consumer must tolerate redelivery.
- 2026-12-04: YOLO area ≠ new deforestation. The Roboflow model outlines *all* cleared land in view (old clearings, existing mine pits) and flickers between dates (Sandur mine: 0.45 → 0 → 0.55 km²; pristine Kudremukh forest: 0.45 km² at T-30 only). Using the YOLO total as "lost area" overstated loss ~10× and alerted on noise. Lesson: measure loss from year-over-year spectral change; use YOLO *growth* only as corroboration; ignore YOLO-only trends that spectral change contradicts.
- 2026-12-04: Public Overpass servers were at capacity (502/504, mirrors returning XML errors) for hours. Lesson: never make critical signals depend on Overpass — protected areas come from WDPA; OSM is optional context with retry + mirror + a 60 s per-source timeout so a scan never stalls.
- 2026-12-04: Sentinel-2 L2A (processing baseline ≥ 04.00) stores DN = reflectance×10000 + 1000. Render bands with `rescale=1000,6000` to get reflectance 0–0.5; forgetting the offset skews every index.
- 2026-12-04: jsPDF's built-in fonts can't draw "→", "≈" or subscript "₂" — use ASCII ("->", "~", "CO2") in PDF text.
- 2026-12-04: Sentinel-1 RTC on Planetary Computer — `expression=10*log10(vh)` returns HTTP 424, and an 8-bit PNG quantises cleared-ground backscatter too coarsely. Fetch raw floats as `.npy` (`assets=vh&assets=vv` → shape (3,h,w): VH, VV, mask) and convert to dB in code. Compare only passes from the same relative orbit.
- 2026-12-04: One clearing raised both a `mining` and a `radar_loss` alert (5 duplicate alerts on a 7-tile region test). Lesson: a corroborating signal must not alert on its own when the primary signal already alerted — radar alerts only when clouds blind the optical check.
- 2026-12-04: WDPA polygons for big areas (Western Ghats eco-sensitive zone) are ~60k points / 1.4 MB. Request with `maxAllowableOffset=0.0003`, cache per tile, and rasterise with a scanline fill that skips edges outside the tile's latitudes (edges left of the tile still count for parity).
- 2026-12-04: Test fakes that route requests with `url.includes(id)` silently matched short ids ("a" is in "assets") — use distinctive ids in URL-matching fakes.
- 2026-12-04: Run check — fresh pull needed `npm install` (8 deps missing: multer, exifr, leaflet, react-leaflet, jspdf, jpeg-js + types) or the server won't start. Overpass mirrors were down (overpass-api.de 406/502; private.coffee and kumi.systems return "open64 ... osm3s_osm_base" DB errors), so OSM/exposure context comes back in `sourceErrors`; `OVERPASS_URL=https://maps.mail.ru/osm/tools/overpass/api/interpreter` worked. The startup `TimeoutNegativeWarning` comes from kafkajs' requestQueue (`throttledUntil = -1`) on newer Node and is harmless. On Windows, piping API JSON into Python mis-decodes UTF-8 (shows `Â·`); that's a console artefact, not bad data.
- 2026-12-04: Failed scans were requeued forever on every sweep, and queued/processing watches were re-enqueued too. Fix: `markQueued` before enqueueing, skip queued/processing unless older than 45 min, retry failures with exponential backoff (`retryDelayMs`). Lesson: every retry loop needs backoff and a staleness rule.
- 2026-12-04: Overpass mirrors tried one after another took ~37 s, and sometimes all mirrors are degraded at once. Race mirrors with `Promise.any` + abort, and give optional context a short budget (8 s) — a late answer still warms the Redis cache.
- 2026-12-04: Cropland harvest and leaf-off in deciduous forest were reported as forest loss. Mask pixels both WorldCover and IO LULC call crop/built, and drop vegetation_loss when the 13-month NDVI profile says deciduous and the tile-wide shift is seasonal.
- 2026-12-04: Percentile-based "low months" broke when most months had the same NDVI — use the bottom third of the range instead.
- 2026-12-04: Planetary Computer HGB biomass is stored ×10 (MgC/ha × 10) — scale by 0.1, calibrate against a known forest before trusting units.
- 2026-12-04: Importing a non-type backend module (with Node deps) into `src/` broke the browser bundle. Shared constants go in dependency-free files (e.g. `backend/scan_stages.ts`); otherwise use `import type` only.
- 2026-12-04: Evidence scores of 99–100 overclaimed. Cap at 95; certainty only comes from field verification (Accuracy tab).
- 2026-12-04 (ranger phone app, `mobile-app/`): `vite.config.ts` already had a `build` block (manualChunks) when a second `build` key was added for the phone entry → TS1117, and JS keeps only the last key, so chunking would silently vanish. Lesson: re-read config files just before editing and merge into existing keys.
- 2026-12-04: PowerShell `$env:X=''` *deletes* the variable, so dotenv then loads it from `.env` — an "empty" OFFICER_PIN kept the PIN, and Telegram stayed on, so test dispatches would have messaged the real chat. For a throwaway local server use `DOTENV_CONFIG_PATH=<test.env>` with its own `PORT`, `REDIS_URL=redis://localhost:6379/<db>` and `KAFKA_TOPIC_PREFIX`, and no alert-channel keys.
- 2026-12-04: `/api/field/status` listed WSL (172.23.x) and VirtualBox (192.168.56.x) adapters before Wi-Fi, so the dashboard QR sent phones to an unreachable IP. Rank addresses (`lanAddresses` in `backend/field_app.ts`): Wi-Fi first, virtual adapters last.
- 2026-12-04: Phone app showed "Sign in needed" whenever the server was unreachable (it guessed PIN mode). Offline, keep the last known answer (`localStorage`) instead of guessing; and show "no connection", not "Failed to fetch".
- 2026-12-04: Dev gotchas — Node `execSync` of `powershell Start-Process` hangs (the server inherits the pipe handles); start servers from the PowerShell tool. Force-killed Kafka consumers keep their group "not empty" for `sessionTimeout` (90 s) — wait before deleting test groups. Git Bash rewrites `/opt/...` in `docker exec` — set `MSYS_NO_PATHCONV=1`. Two Vite middleware dev servers on one PC fight over HMR port 24678 ("[vite] failed to connect to websocket" in the second) — harmless.
