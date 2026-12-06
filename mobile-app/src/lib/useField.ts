import { useCallback, useEffect, useRef, useState } from 'react';
import { createKV, type KV } from './kv';
import { mergeAlerts, arrivedIds, applyVerification, TYPE_LABEL, type FieldAlert } from './alerts';
import type { PackedAlert } from '../../../backend/alert_link';
import { enqueueCheck, flushOutbox, pendingChecks, failedChecks, type PendingCheck, type FlushResult } from './outbox';
import { api, sendCheck, sendRelay, type AlertImages } from './api';
import { demoCorruptOn, deviceLabel, enqueueRelay, failedRelays, flushRelays, markViaTransfer, pendingRelays, receivedAlert, setDemoCorrupt, viaTransferIds, type RelayItem } from './relay';
import { corruptOneByte, type AlertPayload, type CheckPayload, type Envelope } from './transfer';
import { deviceKey, markRegistered, signEnvelope } from './device_key';
import { QR_TRANSFER } from './features';
import { useFieldStream, useOnline } from './live';
import { alertRanger } from './notify';

// All of the phone's data in one hook:
//  · alerts: IndexedDB copy, shown instantly (also with no signal), then
//    refreshed from /api/alerts and kept live by the SSE stream
//  · images: before/after crops saved per alert for offline viewing
//  · outbox: field checks waiting for signal

/** Alerts whose satellite images are saved ahead of a trip. */
const PREFETCH_IMAGES = 20;
/** Safety net if the live stream silently dies (some carriers kill idle connections). */
const FALLBACK_REFRESH_MS = 60_000;
/** While the live stream is down (e.g. behind a proxy that buffers it), check this often instead. */
const NO_STREAM_REFRESH_MS = 10_000;

export function useField(started: boolean) {
  const [kv, setKv] = useState<KV | null>(null);
  const [persistent, setPersistent] = useState(false);
  const [alerts, setAlerts] = useState<FieldAlert[]>([]);
  const [pending, setPending] = useState<PendingCheck[]>([]);
  const [failed, setFailed] = useState<PendingCheck[]>([]);
  const [lastSync, setLastSync] = useState<string | null>(null);
  /** Has this phone ever synced? Only the very first download is history (no alarm). */
  const syncedRef = useRef(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [seen, setSeen] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<FieldAlert | null>(null);
  const [savedImages, setSavedImages] = useState<Set<string>>(new Set());
  /** Field checks received by QR, waiting to be uploaded from this phone. */
  const [relays, setRelays] = useState<RelayItem[]>([]);
  /** Relayed checks the server refused (altered in transit / implausible). */
  const [relayFailed, setRelayFailed] = useState<RelayItem[]>([]);
  const [demoCorrupt, setDemoCorruptState] = useState(demoCorruptOn);
  /** Whether checks this phone passes on are signed: 'signed', 'unregistered' (needs officer sign-in) or 'unavailable' (plain http). */
  const [signing, setSigning] = useState<'signed' | 'unregistered' | 'unavailable'>('unavailable');
  /** Alerts that reached this phone by airplane-mode transfer. */
  const [via, setVia] = useState<Set<string>>(new Set());

  const alertsRef = useRef(alerts);
  const startedRef = useRef(started);
  startedRef.current = started;
  const online = useOnline();

  // ── load the offline copy ──────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { kv, persistent } = await createKV();
      const [cached, sync, seenIds, withImages] = await Promise.all([
        kv.get<FieldAlert[]>('alerts'), kv.get<string>('lastSync'), kv.get<string[]>('seen'), kv.get<string[]>('withImages'),
      ]);
      if (cancelled) return;
      alertsRef.current = cached ?? [];
      setAlerts(alertsRef.current);
      setLastSync(sync ?? null);
      syncedRef.current = !!sync;
      setSeen(new Set(seenIds ?? []));
      setSavedImages(new Set(withImages ?? []));
      setPending(await pendingChecks(kv));
      setFailed(await failedChecks(kv));
      setRelays(await pendingRelays(kv));
      setRelayFailed(await failedRelays(kv));
      setVia(new Set(await viaTransferIds(kv)));
      setPersistent(persistent);
      setKv(kv);
      // Ask the browser not to evict our data under storage pressure
      void navigator.storage?.persist?.().catch(() => {});
    })();
    return () => { cancelled = true; };
  }, []);

  const commit = useCallback(async (next: FieldAlert[]) => {
    alertsRef.current = next;
    setAlerts(next);
    await kv?.set('alerts', next);
  }, [kv]);

  const announce = useCallback((list: FieldAlert[]) => {
    const loud = list.filter((a) => !a.quiet); // covered by the main alert of the same scan
    if (!startedRef.current || !loud.length) return;
    const top = [...loud].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    setBanner(top);
    alertRanger(top);
  }, []);

  // ── images for offline use ─────────────────────────────────────────────
  /** Saves one alert's crops; counts it only if there is an actual image (unwatched spots have none). */
  const saveImages = useCallback(async (id: string, images: AlertImages) => {
    if (!kv) return;
    await kv.set(`img:${id}`, images);
    if (!images.before && !images.after) return;
    setSavedImages((s) => {
      const next = new Set(s).add(id);
      void kv.set('withImages', [...next].slice(-200));
      return next;
    });
  }, [kv]);

  const prefetching = useRef(false);
  const prefetchImages = useCallback(async (list: FieldAlert[]) => {
    if (!kv || prefetching.current) return;
    prefetching.current = true;
    try {
      for (const a of list.filter((x) => !x.verification).slice(0, PREFETCH_IMAGES)) {
        if (await kv.get(`img:${a.id}`)) continue;
        try {
          await saveImages(a.id, await api.images(a.id));
        } catch { break; } // offline or server busy: try again on next sync
      }
    } finally { prefetching.current = false; }
  }, [kv, saveImages]);

  const getImages = useCallback(async (id: string): Promise<AlertImages | null> => {
    const cached = await kv?.get<AlertImages>(`img:${id}`);
    if (cached) return cached;
    try {
      const images = await api.images(id);
      await saveImages(id, images);
      return images;
    } catch { return null; }
  }, [kv, saveImages]);

  // ── sync ───────────────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    if (!kv) return;
    try {
      const incoming = await api.alerts();
      const prev = alertsRef.current;
      const next = mergeAlerts(prev, incoming);
      // Alerts that arrived while the phone was away. A first-ever sync downloads
      // history, which is not news — only announce when we already had a copy.
      const dayAgo = Date.now() - 86400e3;
      const fresh = syncedRef.current
        ? arrivedIds(prev, next).map((id) => next.find((a) => a.id === id)!).filter((a) => !a.verification && Date.parse(a.createdAt) > dayAgo)
        : [];
      await commit(next);
      syncedRef.current = true;
      const at = new Date().toISOString();
      setLastSync(at);
      await kv.set('lastSync', at);
      setSyncError(null);
      announce(fresh);
      void prefetchImages(next);
    } catch (e) {
      const msg = (e as Error).message || '';
      // fetch() reports "Failed to fetch" / "NetworkError…" / a timeout when the server can't be reached
      setSyncError(/fetch|network|abort|timeout/i.test(msg) || !msg ? 'Server not reachable, showing saved alerts' : msg);
    }
  }, [kv, commit, announce, prefetchImages]);

  /** Uploads field checks other phones passed to this one by QR. */
  const flushRelaysNow = useCallback(async () => {
    if (!kv) return null;
    // Demo switch: upload a copy with one character changed (the server must refuse it)
    const corrupt = demoCorruptOn();
    const r = await flushRelays(kv, (item) => sendRelay(corrupt ? { ...item, envelope: corruptOneByte(item.envelope) } : item, deviceLabel()));
    setRelays(r.remaining);
    if (r.dropped.length) setRelayFailed(await failedRelays(kv));
    if (r.sent.length) {
      let next = alertsRef.current;
      for (const { envelope: e } of r.sent) {
        next = applyVerification(next, { targetId: e.payload.alertId, verdict: e.payload.verdict, at: e.payload.at, note: e.payload.note, by: e.payload.by, photo: e.payload.photo });
      }
      await commit(next);
    }
    return r;
  }, [kv, commit]);

  /** Registers this phone's public key with the server once (needs signal and an officer sign-in). */
  const registerDevice = useCallback(async () => {
    if (!kv || !QR_TRANSFER) return; // keys only sign QR-relayed checks
    try {
      const dk = await deviceKey(kv);
      if (!dk) { setSigning('unavailable'); return; }
      if (dk.registeredWith?.includes(location.origin)) { setSigning('signed'); return; }
      setSigning('unregistered');
      if (!navigator.onLine) return;
      await api.registerDevice({ id: dk.id, publicKey: dk.publicJwk, label: deviceLabel() });
      await markRegistered(kv, dk, location.origin);
      setSigning('signed');
    } catch { /* not signed in yet or no signal: tried again on the next sync */ }
  }, [kv]);

  /** A packet this phone seals, signed once the server knows this phone's key (unsigned before that). */
  const signPacket = useCallback(async <P,>(env: Envelope<P>): Promise<Envelope<P>> => {
    if (!kv) return env;
    try {
      const dk = await deviceKey(kv);
      return dk?.registeredWith?.includes(location.origin) ? await signEnvelope(env, dk) : env;
    } catch { return env; }
  }, [kv]);

  const flush = useCallback(async (): Promise<FlushResult | null> => {
    if (!kv) return null;
    void registerDevice();
    void flushRelaysNow();
    const r = await flushOutbox(kv, sendCheck);
    setPending(r.remaining);
    setFailed(await failedChecks(kv));
    if (r.sent.length) {
      let next = alertsRef.current;
      for (const c of r.sent) next = applyVerification(next, { targetId: c.alertId, verdict: c.verdict, at: c.createdAt, note: c.note, by: c.by, location: c.location, photo: c.photo });
      await commit(next);
    }
    return r;
  }, [kv, commit, flushRelaysNow, registerDevice]);

  /**
   * A packet read from another phone's QR code. An alert joins the feed; a
   * field check waits in the relay outbox and goes up when there is signal.
   * A packet that no longer matches its fingerprint is refused.
   */
  const receivePacket = useCallback(async (env: Envelope, intact: boolean): Promise<{ ok: boolean; message: string; alertId?: string }> => {
    if (!kv) return { ok: false, message: 'Storage is not ready yet' };
    if (!intact) return { ok: false, message: 'Altered in transit — this packet does not match its fingerprint and was not saved.' };
    if (env.kind === 'alert') {
      const a = receivedAlert(env as Envelope<AlertPayload>);
      await commit(mergeAlerts(alertsRef.current, [a]));
      // Satellite thumbnails that came with the packet: viewable offline at once
      // (full-size pictures this phone already saved are kept)
      const imgs = (env as Envelope<AlertPayload>).payload.images;
      const have = await kv.get<AlertImages>(`img:${a.id}`);
      if ((imgs?.before || imgs?.after) && !have?.before && !have?.after) {
        await saveImages(a.id, { before: imgs.before ?? null, after: imgs.after ?? null, beforeLabel: 'Before (by QR)', afterLabel: 'Now (by QR)' });
      }
      await markViaTransfer(kv, a.id);
      setVia((s) => new Set(s).add(a.id));
      return { ok: true, message: `Alert received from ${env.from}: ${a.title}`, alertId: a.id };
    }
    const queued = await enqueueRelay(kv, env as Envelope<CheckPayload>);
    const mine = queued.find((x) => x.envelope.id === env.id)!;
    setRelays(queued);
    const { alertId } = env.payload as CheckPayload;
    if (navigator.onLine) {
      // Say how the upload went if the server answers quickly. Runs are serial, so once ours is
      // done this receipt is settled — whichever run uploaded it (a reconnect may have got there first).
      const settled = await Promise.race([flushRelaysNow().then(() => true), new Promise<false>((res) => setTimeout(() => res(false), 5000))]);
      if (settled) {
        const refused = (await failedRelays(kv)).find((x) => x.envelope.id === env.id && x.receivedAt === mine.receivedAt);
        if (refused) return { ok: false, message: `Rejected ✗ — the control room refused the check from ${env.from}: ${refused.lastError}`, alertId };
        if (!(await pendingRelays(kv)).some((x) => x.envelope.id === env.id)) {
          return { ok: true, message: `Field check from ${env.from} received and uploaded to the control room ✓`, alertId };
        }
      }
    }
    return { ok: true, message: `Field check from ${env.from} received — it will be uploaded as soon as this phone has signal.`, alertId };
  }, [kv, commit, flushRelaysNow, saveImages]);

  const submitCheck = useCallback(async (check: Parameters<typeof enqueueCheck>[1]) => {
    if (!kv) throw new Error('Storage is not ready yet');
    await enqueueCheck(kv, check);
    setPending(await pendingChecks(kv));
    return flush();
  }, [kv, flush]);

  /**
   * An alert opened from the SMS link (#a=…): added from the link itself, so it opens
   * with no signal (compass, distance, map links). Replaced by the full alert online.
   */
  const openFromLink = useCallback(async (p: PackedAlert): Promise<string> => {
    if (!alertsRef.current.some((a) => a.id === p.i)) {
      const stub = {
        id: p.i, aoi_id: '', type: p.t, severity: p.s, name: p.n,
        title: `${TYPE_LABEL[p.t] ?? 'Forest alert'}${p.n ? ` — ${p.n}` : ''}`,
        message: 'Opened from the SMS. Full details load when the phone is online.',
        coords: { lat: p.la, lng: p.lo }, dedupKey: `sms-link:${p.i}`, createdAt: new Date().toISOString(),
      } as FieldAlert;
      await commit(mergeAlerts(alertsRef.current, [stub]));
    }
    return p.i;
  }, [commit]);

  // Back online: replace alerts opened from an SMS link with the full alert
  useEffect(() => {
    if (!online || !kv) return;
    const stubs = alertsRef.current.filter((a) => a.dedupKey?.startsWith('sms-link:'));
    for (const s of stubs) {
      api.alert(s.id).then((full) => commit(mergeAlerts(alertsRef.current, [full]))).catch(() => { /* not on this server, or still offline */ });
    }
  }, [online, kv, alerts.length, commit]);

  const markSeen = useCallback((id: string) => {
    setSeen((s) => {
      if (s.has(id)) return s;
      const next = new Set(s).add(id);
      void kv?.set('seen', [...next].slice(-500));
      return next;
    });
  }, [kv]);

  // ── live stream ────────────────────────────────────────────────────────
  const connected = useFieldStream({
    onHello: () => { void refresh(); void flush(); },
    onAlert: (e) => {
      void commit(mergeAlerts(alertsRef.current, [e.alert]));
      announce([e.alert]);
      void prefetchImages([e.alert]);
    },
    onVerification: (e) => {
      if (alertsRef.current.some((a) => a.id === e.targetId)) {
        void commit(applyVerification(alertsRef.current, { targetId: e.targetId, verdict: e.verdict as any, at: e.at }));
      }
    },
  }, !!kv);

  // Back online → send waiting checks and catch up
  useEffect(() => { if (online && kv) { void flush(); void refresh(); } }, [online, kv]);

  useEffect(() => {
    if (!kv) return;
    // Live stream down → check every 10 s so a new alert still rings within seconds
    const t = setInterval(() => { if (navigator.onLine) void refresh(); }, connected ? FALLBACK_REFRESH_MS : NO_STREAM_REFRESH_MS);
    return () => clearInterval(t);
  }, [kv, refresh, connected]);

  return {
    /** The phone's offline store (Night watch keeps its saved list in it). */
    kv,
    ready: !!kv, persistent, alerts, pending, failed, lastSync, syncError, seen, banner, savedImages,
    connected, online, relays, relayFailed, via, demoCorrupt, signing,
    refresh, flush, submitCheck, getImages, markSeen, receivePacket, signPacket, openFromLink,
    setDemoCorrupt: (on: boolean) => { setDemoCorrupt(on); setDemoCorruptState(on); },
    dismissBanner: () => setBanner(null),
  };
}

export type FieldState = ReturnType<typeof useField>;
