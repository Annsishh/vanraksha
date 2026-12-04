# CanopyWatch Field: ranger phone app, implementation plan

**Goal:** a ranger opens an app on their phone. When an officer creates an alert on the main website, or a scan raises one, the phone shows it within about a second. The ranger then navigates to the spot and records a field check, even without mobile signal.

## Key decisions

| Decision | Choice | Why |
|---|---|---|
| App type | **PWA** (installable web app) | No app store or Play Console account, and no Expo build. The phone opens a URL and adds it to the home screen. Same React/TypeScript as the website. |
| Where it lives | `mobile-app/` (source), served by the **same Express server** at `/mobile-app/` | One server, one port and one tunnel for the demo. Shares types (`AlertEvent`, `Verification`) and helpers with the website. |
| Real-time path | Existing **Kafka → notifier → Redis pub/sub → SSE** (`/api/stream`) | Already used by the website. A phone is just another SSE client (`?client=field`), so every API server reaches every phone. |
| Offline | Service worker (app files) + IndexedDB (alerts, images, outbox) | The app opens and shows saved alerts with no signal. Field checks wait in an outbox. |
| Auth | Existing officer PIN → signed token (`/api/auth/login`) | Reading alerts is open, as on the website. Dispatching and verifying need an officer token. |

### How an alert reaches the phone

```
Website: "Send to field phones"        Scan worker (real detection)
        │ POST /api/alerts/dispatch             │ onScanComplete
        ▼                                       ▼
   Kafka  deforestation-events  ◄───────────────┘
        │
        ▼
   Notifier (group canopywatch-notifier)
     · Redis SET NX dedup (one alert per event)
     · Telegram / WhatsApp / SMS / voice (if configured)
     · store.pushAlert → Redis LIST alerts + PUBLISH canopywatch:live
        │
        ▼
   Every API server: SUBSCRIBE canopywatch:live → /api/stream (SSE)
        │
        ├──► Website toast + dashboard
        └──► Phone (/mobile-app/): banner + vibration + sound + system notification
```

Dispatches go through Kafka, not straight into Redis, so a field alert gets the same treatment as a detected one: deduplication, every channel, and the audit trail.

## Phases

### Phase 1: live alerts on the phone (this iteration)
Backend
- [x] New alert type `field_check` (title and body in en / hi / kn), raised by an officer, not a model. It is excluded from model precision and stats, like test alerts.
- [x] `POST /api/alerts/dispatch` (officer): `{ aoi_id | coords, name?, severity?, note? }` → builds the alert and publishes it to the `deforestation-events` topic. Returns 202.
- [x] `GET /api/alerts/:id/images`: before/after Sentinel-2 crops for one alert, so the phone can save them for offline use.
- [x] `GET /api/field/status`: connected phones and the LAN/HTTPS URLs to open on a phone. `/api/stream?client=field` counts phones.
- [x] Verification accepts the ranger's GPS position. The server stores the distance from the alert spot as evidence of an on-site check.
- [x] `/mobile-app/sw.js`, the manifest and icons are served by Express in dev and prod. The Vite build has a second entry for `mobile-app/index.html`.

Website
- [x] Dashboard card **Field phones**: phone count, a link and QR code to open the app, and a form to send a field alert (watched area or coordinates, severity, note).

Phone app (`mobile-app/`)
- [x] "Start shift" screen. The tap unlocks sound and vibration and asks for notification permission (browsers require a tap first).
- [x] Live alert list. New alerts trigger a banner, vibration, a beep and a system notification (HTTPS only). Shows a Live / Offline status dot.
- [x] Alert detail: severity, message, officer note, before/after satellite images, coordinates.
- [x] Navigation: GPS distance, a compass arrow and **Open in Google Maps** / `geo:` (Organic Maps, OsmAnd).
- [x] Field check: Confirmed / False alarm / Could not tell, plus a note and GPS position. It goes into an **offline outbox** and is sent when the phone is back online.
- [x] Offline: the app opens from the service-worker cache, and alerts and images come from IndexedDB. The phone catches up on missed alerts when it reconnects.

Tests (written before shipping, per CLAUDE.md)
- [x] `tests/field_app.test.ts`: geo maths, alert merge, outbox (retry, drop, keep after failure), dispatch validation, the dispatch → Kafka → notifier → SSE path end to end, images endpoint, location on verification, static PWA files.

**Verified on 2026-12-04** against real Kafka + Redis (isolated test server) and headless Chrome at phone size:
- Website dispatch → phone stream: 1.56 s cold (first producer connect), **0.9–1.1 s** warm.
- Notifier dedup: a redelivered dispatch is stored once.
- Offline: service worker controls the page (34 files cached). With the **server stopped**, a reload still opens the app with all saved alerts. A field check is queued ("1 to send"). After the server restarts, the phone sends it by itself, either while still open or when reopened. The server stored the GPS position and the distance to the spot (8 m).
- `npm test`: 351 tests pass (37 in `tests/field_app.test.ts`). `npm run lint` is clean. `vite build` emits `dist/mobile-app/index.html`.

### Phase 2: assignment and ranger identity
- Ranger profiles (name, range, device code). **Send to ranger X** on any existing alert.
- Alert lifecycle `new → assigned → en route → checked`, shown on the website.
- A per-ranger "trip pack" (only their alerts), so a lost phone exposes less.
- Photo with each field check (compressed on the phone to about 1600 px / 300 KB, queued in the outbox).
- Outbox entries carry a `clientId`. The server claims it with `SET NX` (at-least-once, like Kafka).
- A `field-checks` Kafka topic. A consumer updates the alert status and stores labels for retraining.

### Phase 3: notifications when the app is closed (Web Push)
- VAPID keys and the `web-push` library. Phones register a push subscription, stored in Redis per ranger.
- The notifier sends a push alongside Telegram/SMS. The service worker shows it, and tapping opens the alert.
- iPhone: only for an installed home-screen app on iOS 16.4+. Android: works in Chrome.

### Phase 4: offline maps
- The alert's Sentinel-2 tile as a Leaflet `ImageOverlay` with a live GPS dot. It's free to cache, and it shows the actual clearing.
- An optional district basemap as one PMTiles file (Protomaps OSM extract), downloaded on Wi-Fi.
- **Don't** pre-cache OSM or Esri tiles: their terms forbid bulk offline downloads.
- A GPS breadcrumb track saved with the field check.

### Phase 5: hardening
- Expire downloaded alerts after N days and allow remote wipe or device token revocation.
- Count phones per server in Redis (presence keys with TTL) instead of one process's counter.
- Playwright offline test: `context.setOffline(true)` → app loads → submit a check → back online → it appears on the dashboard.

## Running it on a phone

1. `docker compose up -d`, then `npm run dev` (or `npm run start:prod` for a stable demo build).
2. **Same Wi-Fi (quickest):** open `http://<laptop-LAN-IP>:3000/mobile-app/`. Dashboard → *Field phones* shows the exact URL and a QR code. Allow Node through Windows Firewall when Windows asks.
   - Works over plain HTTP: live alerts, banner, vibration, sound, offline alert list (IndexedDB), field checks.
   - Needs HTTPS: install to home screen, offline app opening (service worker), GPS, compass, system notifications.
3. **HTTPS (full PWA):** `winget install --id Cloudflare.cloudflared`, then `cloudflared tunnel --url http://localhost:3000`. Open the `https://….trycloudflare.com/mobile-app/` URL on the phone and choose **Add to Home Screen**. Set `PUBLIC_URL` to that URL so the dashboard QR code points to it.
4. Tap **Start shift** on the phone. On the website go to Dashboard → *Field phones* → **Send to field phones**. The phone buzzes within about a second.

## Known limits (Phase 1)
- With the app fully closed, alerts arrive when it is next opened, or by Telegram/SMS/voice. True background push is Phase 3.
- The phone count is per server process. That's fine for one server; Phase 5 moves it to Redis.
- In `npm run dev` the Vite client reloads the page when the connection returns. The outbox is saved, so nothing is lost. Use `npm run start:prod` for demos.
