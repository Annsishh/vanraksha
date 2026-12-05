import axios from 'axios';
import type { AlertEvent, CitizenReport, Store, Verification } from '../store';
import type { Coords } from '../data_fetcher/sentinel_fetcher';
import { rangerSummary, fmtMinutes, ESCALATE_AFTER_MINUTES } from '../ranger';
import { actionKeyboard, displayName, escapeHtml, istTime, parseCallback, type InlineKeyboard } from './telegram_ui';
import { shrinkPhoto } from './photo_shrink';

// ---------------------------------------------------------------------------
// Two-way Telegram bot for the rangers' group.
//   • Button presses on alerts / citizen reports → field verification or
//     "on my way" acknowledgement, stored in Redis and pushed live to every
//     dashboard (the Accuracy and Ranger tabs update instantly).
//   • Commands: /status, /today, /alerts, /scan <lat>, <lng> [name], /help.
//   • Posts new citizen reports and escalations of unanswered alerts.
// Updates arrive by long polling (getUpdates), so it works on a laptop with
// no public URL. Only the configured group chats are obeyed.
// ---------------------------------------------------------------------------

type Post = (url: string, body: any, config?: any) => Promise<{ data: any }>;

export interface TelegramBotDeps {
  token: string;
  /** The rangers' group. */
  chatId: string;
  /** Optional senior officers' group for escalations (defaults to chatId). */
  escalationChatId?: string | null;
  store: Store;
  post?: Post;
  now?: () => Date;
  /** Queues a satellite scan (the same path as POST /api/monitor). */
  startScan?: (coords: Coords, name: string) => Promise<{ aoi_id: string }>;
}

const SEVERITY_ICON: Record<string, string> = { critical: '🚨', high: '🔴', medium: '🟠', low: '🟢' };
const VERDICT_TEXT: Record<Verification['verdict'], string> = {
  confirmed: '✅ <b>Confirmed on the ground</b>', false_alarm: '❌ <b>False alarm</b>', unsure: '❔ <b>Could not tell</b>',
};

export const HELP_TEXT = [
  '🌳 <b>VanRakshak ranger bot</b>',
  'Tap the buttons under an alert: ✅ confirmed · ❌ false alarm · ❔ unsure · 🚶 on my way.',
  '',
  '/status – open alerts and who is responding',
  '/alerts – the 5 most urgent open alerts',
  '/today – last 24 hours digest',
  '/scan 15.05, 76.62 [name] – scan a spot now',
  '/help – this message',
].join('\n');

/** "/scan 15.05, 76.62 Sandur north" → coords + name. */
export function parseScanArgs(args: string): { coords: Coords; name: string } | null {
  const m = args.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*(.*)$/);
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return null;
  return { coords: { lat, lng }, name: m[3].trim().slice(0, 80) || `${lat.toFixed(4)}, ${lng.toFixed(4)}` };
}

export class TelegramBot {
  private post: Post;
  private now: () => Date;
  private offset = 0;
  private running = false;
  private allowed: Set<string>;

  constructor(private deps: TelegramBotDeps) {
    this.post = deps.post ?? axios.post;
    this.now = deps.now ?? (() => new Date());
    this.allowed = new Set([deps.chatId, deps.escalationChatId].filter((x): x is string => !!x).map(String));
  }

  private api(method: string) { return `https://api.telegram.org/bot${this.deps.token}/${method}`; }
  private call(method: string, body: unknown, timeout = 15000) { return this.post(this.api(method), body, { timeout }); }

  // ── Incoming updates ──────────────────────────────────────────────────────
  async handleUpdate(update: any): Promise<void> {
    if (update?.callback_query) await this.onCallback(update.callback_query);
    else if (update?.message?.text) await this.onMessage(update.message);
  }

  private async onCallback(cq: any) {
    const answer = (text: string, alert = false) =>
      this.call('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert }).catch(() => {});
    const chatId = String(cq.message?.chat?.id ?? '');
    if (!this.allowed.has(chatId)) { await answer('This chat is not linked to VanRakshak.', true); return; }
    const parsed = parseCallback(cq.data);
    if (!parsed) { await answer('Unknown button.'); return; }
    if (parsed.action === 'noop') { await answer('Already recorded.'); return; }

    const { store } = this.deps;
    const target = parsed.kind === 'alert'
      ? (await store.listAlerts()).find((a) => a.id === parsed.id)
      : (await store.listReports()).find((r) => r.id === parsed.id);
    if (!target) {
      // Usually means a second VanRakshak server (another PC, a teammate's laptop) is polling this bot
      // with its own database: Telegram hands each button press to whichever server asked last.
      await answer(`This ${parsed.kind} is no longer on this VanRakshak server. If it was sent just now, another server is running with the same bot token: keep one running, or set TELEGRAM_BOT_POLL=false on the rest.`, true);
      return;
    }

    const by = displayName(cq.from);
    const at = this.now().toISOString();
    const verifications = await store.listVerifications();
    const existing = verifications.find((v) => v.targetId === parsed.id);
    const acks = parsed.kind === 'alert' ? await store.listAcks() : [];
    let ack = acks.find((a) => a.alertId === parsed.id);
    let verification = existing;
    let reply: string;

    if (parsed.action === 'on_my_way') {
      if (existing) { await answer('Already verified — no need to go.'); return; }
      if (ack) { await answer(`${ack.by} is already on the way.`); return; }
      ack = { alertId: parsed.id, by, via: 'telegram', at };
      await store.saveAck(ack);
      await answer('Logged. Stay safe — tap ✅ / ❌ once you are there.');
      reply = `🚶 <b>${escapeHtml(by)}</b> is on the way · ${istTime(at)}`;
    } else {
      if (existing) { await answer(`Already marked by ${existing.by ?? 'an officer'}.`); return; }
      verification = { targetId: parsed.id, kind: parsed.kind, verdict: parsed.action, by, at };
      await store.saveVerification(verification);
      await answer('Recorded — accuracy dashboard updated.');
      reply = `${VERDICT_TEXT[parsed.action]} by ${escapeHtml(by)} · ${istTime(at)}`;
    }

    const kb = actionKeyboard({ kind: parsed.kind, id: parsed.id, coords: target.coords, aoi_id: 'aoi_id' in target ? target.aoi_id : undefined },
      { ...(ack ? { ack } : {}), ...(verification ? { verification } : {}) });
    await Promise.all([
      this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: kb } }).catch(() => {}),
      this.call('sendMessage', { chat_id: chatId, text: reply, parse_mode: 'HTML', reply_to_message_id: cq.message.message_id }).catch(() => {}),
    ]);
  }

  private async onMessage(msg: any) {
    const chatId = String(msg.chat?.id ?? '');
    const text: string = msg.text.trim();
    if (!text.startsWith('/')) return;
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd.slice(1).split('@')[0].toLowerCase();
    const args = rest.join(' ');
    const reply = (t: string, keyboard?: InlineKeyboard) => this.call('sendMessage', {
      chat_id: chatId, text: t, parse_mode: 'HTML', disable_web_page_preview: true,
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    }).catch((err) => console.warn('[TelegramBot] reply failed:', err?.response?.data?.description ?? err?.message));

    if (!this.allowed.has(chatId)) {
      if (cmd === 'start' || cmd === 'help' || cmd === 'chatid') await reply(`This chat is not linked to VanRakshak.\nChat id: <code>${escapeHtml(chatId)}</code> — put it in TELEGRAM_CHAT_ID to link it.`);
      return;
    }
    switch (cmd) {
      case 'start': case 'help': await reply(HELP_TEXT); return;
      case 'status': await reply(await this.statusText()); return;
      case 'today': await reply(await this.todayText()); return;
      case 'alerts': await this.sendOpenAlerts(reply); return;
      case 'scan': {
        const parsed = parseScanArgs(args);
        if (!parsed) { await reply('Usage: <code>/scan 15.05, 76.62 [name]</code>'); return; }
        if (!this.deps.startScan) { await reply('Scanning from Telegram is not enabled on this server.'); return; }
        try {
          const { aoi_id } = await this.deps.startScan(parsed.coords, parsed.name);
          await reply(`🛰 Scan queued for <b>${escapeHtml(parsed.name)}</b> (<code>${aoi_id}</code>).\nIt is now on the watchlist; any loss found will be posted here.`);
        } catch (err) {
          await reply(`Could not queue the scan: ${escapeHtml((err as Error).message)}`);
        }
        return;
      }
      default: await reply(`Unknown command. ${HELP_TEXT}`);
    }
  }

  private async summary() {
    const { store } = this.deps;
    const [alerts, acks, escalations, verifications, reports] = await Promise.all([
      store.listAlerts(), store.listAcks(), store.listEscalations(), store.listVerifications(), store.listReports(),
    ]);
    return { s: rangerSummary({ alerts, acks, escalations, verifications, reports, now: this.now() }), alerts, verifications };
  }

  async statusText(): Promise<string> {
    const { s } = await this.summary();
    const watched = (await this.deps.store.listWatches()).length;
    return [
      '📊 <b>VanRakshak status</b>',
      `Watched areas: <b>${watched}</b>`,
      `Open alerts: <b>${s.stats.open}</b> · awaiting response: <b>${s.stats.awaitingResponse}</b> · on the way: <b>${s.stats.onTheWay}</b>`,
      `Overdue (no response > ${fmtMinutes(s.escalateAfterMin)}): <b>${s.stats.overdue}</b>`,
      `Median response time (30 d): <b>${s.stats.medianResponseMin == null ? '—' : fmtMinutes(s.stats.medianResponseMin)}</b>`,
      `Field checks this week: <b>${s.stats.verified7d}</b> · citizen reports to check: <b>${s.reportsToCheck.length}</b>`,
    ].join('\n');
  }

  async todayText(): Promise<string> {
    const { alerts, verifications } = await this.summary();
    const since = this.now().getTime() - 24 * 3600e3;
    const recent = alerts.filter((a) => !a.test && !a.simulation && Date.parse(a.createdAt) >= since);
    const checks = verifications.filter((v) => Date.parse(v.at) >= since);
    const lines = ['🗓 <b>Last 24 hours</b>', `Alerts: <b>${recent.length}</b> · field checks: <b>${checks.length}</b> (${checks.filter((v) => v.verdict === 'confirmed').length} confirmed)`];
    for (const a of recent.slice(0, 8)) lines.push(`${SEVERITY_ICON[a.severity] ?? '⚠️'} ${escapeHtml(a.title)} · ${istTime(a.createdAt)}`);
    if (!recent.length) lines.push('No new alerts. 🌿');
    return lines.join('\n');
  }

  private async sendOpenAlerts(reply: (t: string, k?: InlineKeyboard) => Promise<unknown>) {
    const { s } = await this.summary();
    if (!s.queue.length) { await reply('✅ No open alerts.'); return; }
    await reply(`📋 <b>${s.queue.length} open alert(s)</b> — most urgent first:`);
    for (const i of s.queue.slice(0, 5)) {
      const state = i.state === 'on_the_way' ? `🚶 ${escapeHtml(i.ack!.by)} on the way` : i.overdue ? '⏰ overdue' : i.state === 'escalated' ? '⏫ escalated' : '🆕 no response yet';
      await reply(`${SEVERITY_ICON[i.alert.severity] ?? '⚠️'} <b>${escapeHtml(i.alert.title)}</b>\n${fmtMinutes(i.ageMin)} ago · ${state}`,
        actionKeyboard({ kind: 'alert', id: i.alert.id, coords: i.alert.coords, aoi_id: i.alert.aoi_id || undefined }, { ...(i.ack ? { ack: i.ack } : {}) }));
    }
  }

  // ── Outgoing posts ────────────────────────────────────────────────────────
  /** Posts a new citizen report to the rangers' group with verify buttons. */
  async sendReport(r: CitizenReport, photo: Buffer | null, reporterName?: string): Promise<boolean> {
    const caption = [
      `📸 <b>Citizen report · ${escapeHtml(r.category)}</b>`,
      r.note ? escapeHtml(r.note.slice(0, 600)) : null,
      `📍 ${r.coords.lat.toFixed(5)}, ${r.coords.lng.toFixed(5)} (${r.locationSource === 'exif' ? 'photo GPS' : r.locationSource === 'device' ? 'phone location' : 'picked on map'})`,
      r.nearbyAois.length ? `Near watched area(s): ${r.nearbyAois.join(', ')}` : 'Not near a watched area',
      reporterName ? `Filed by a registered citizen (${escapeHtml(reporterName)})` : 'Filed anonymously',
    ].filter(Boolean).join('\n').slice(0, 1024);
    const keyboard = { inline_keyboard: actionKeyboard({ kind: 'report', id: r.id, coords: r.coords, aoi_id: r.nearbyAois[0] }) };
    if (photo && r.photoMime) {
      try {
        const form = new FormData();
        form.append('chat_id', this.deps.chatId);
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
        form.append('reply_markup', JSON.stringify(keyboard));
        // Phone photos are often several MB: send a 1280 px JPEG (what Telegram shows anyway)
        const small = shrinkPhoto(photo, r.photoMime);
        form.append('photo', new Blob([small.data], { type: small.mime }), `report.${small.mime.split('/')[1] ?? 'jpg'}`);
        await this.post(this.api('sendPhoto'), form, { timeout: 60000 });
        return true;
      } catch (err: any) {
        // Never drop the report because the picture didn't upload — send it as text.
        console.warn('[TelegramBot] report photo not sent, posting text only:', err?.response?.data?.description ?? err?.message);
      }
    }
    try {
      const text = photo && r.photoMime ? `${caption}\n🖼 Photo couldn't be attached — open the report on the dashboard to see it.`.slice(0, 4096) : caption;
      await this.call('sendMessage', { chat_id: this.deps.chatId, text, parse_mode: 'HTML', reply_markup: keyboard });
      return true;
    } catch (err: any) {
      console.warn('[TelegramBot] report not posted:', err?.response?.data?.description ?? err?.message);
      return false;
    }
  }

  /** "No ranger has responded" — to the senior group (or the rangers' group). */
  async sendEscalation(a: AlertEvent, afterMin = ESCALATE_AFTER_MINUTES): Promise<boolean> {
    const chat = this.deps.escalationChatId || this.deps.chatId;
    const text = [
      `⏰ <b>ESCALATION · ${a.severity.toUpperCase()}</b>`,
      `No ranger has responded in ${fmtMinutes(afterMin)}.`,
      `<b>${escapeHtml(a.title)}</b>`,
      `📍 ${a.coords.lat.toFixed(5)}, ${a.coords.lng.toFixed(5)} · raised ${istTime(a.createdAt)}`,
      'Tap 🚶 if someone is going, or forward this to the beat officer.',
    ].join('\n');
    try {
      await this.call('sendMessage', {
        chat_id: chat, text, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: actionKeyboard({ kind: 'alert', id: a.id, coords: a.coords, aoi_id: a.aoi_id || undefined }) },
      });
      return true;
    } catch (err: any) {
      console.warn('[TelegramBot] escalation not posted:', err?.response?.data?.description ?? err?.message);
      return false;
    }
  }

  // ── Long polling ──────────────────────────────────────────────────────────
  async pollOnce(timeoutSec = 25): Promise<number> {
    const { data } = await this.post(this.api('getUpdates'), {
      offset: this.offset, timeout: timeoutSec, allowed_updates: ['message', 'callback_query'],
    }, { timeout: (timeoutSec + 10) * 1000 });
    const updates: any[] = data?.result ?? [];
    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      // One bad update must never stop the bot
      await this.handleUpdate(u).catch((err) => console.error('[TelegramBot] update failed:', err));
    }
    return updates.length;
  }

  start(): () => void {
    if (this.running) return () => { this.running = false; };
    this.running = true;
    void this.call('setMyCommands', { commands: [
      { command: 'status', description: 'Open alerts and who is responding' },
      { command: 'alerts', description: 'Most urgent open alerts' },
      { command: 'today', description: 'Last 24 hours digest' },
      { command: 'scan', description: 'Scan a spot: /scan lat, lng [name]' },
      { command: 'help', description: 'How to use the bot' },
    ] }).catch(() => {});
    const loop = async () => {
      let warned = false;
      while (this.running) {
        try {
          await this.pollOnce();
          warned = false;
        } catch (err: any) {
          const status = err?.response?.status;
          if (!warned) {
            console.warn(`[TelegramBot] polling paused: ${err?.response?.data?.description ?? err?.message}` +
              (status === 409 ? ' (a webhook or another server is already reading this bot\'s updates)' : ''));
            warned = true;
          }
          await new Promise((r) => setTimeout(r, status === 409 ? 60000 : 5000));
        }
      }
    };
    void loop();
    console.log('[TelegramBot] Listening for button presses and commands');
    return () => { this.running = false; };
  }
}
