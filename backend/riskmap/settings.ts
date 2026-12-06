import { DEFAULT_REFRESH_DAYS, type RiskSettings, type RiskTelegramSetup } from './model';

// ---------------------------------------------------------------------------
// Night watch (poaching risk map) settings from .env, and where it posts on
// Telegram: the VanRakshak group (TELEGRAM_CHAT_ID), the same group the
// alerts go to. Decided 2026-12-06: no separate group. Everyone in the group
// sees tonight's spots and the night-fire alerts; the website pages and the
// API stay officer-only.
// ---------------------------------------------------------------------------

/** The VanRakshak group when the Telegram bot is set up (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID). */
export function riskMapChat(env: NodeJS.ProcessEnv, bot: boolean): { chatId: string | null; setup: RiskTelegramSetup } {
  const chat = env.TELEGRAM_CHAT_ID?.trim() || null;
  if (!bot || !chat) return { chatId: null, setup: 'no_bot' };
  return { chatId: chat, setup: 'ok' };
}

const num = (v: string | undefined, ok: (n: number) => boolean, fallback: number) => {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && ok(n) ? n : fallback;
};

export function riskMapSettings(env: NodeJS.ProcessEnv = process.env, setup: RiskTelegramSetup = 'no_bot'): RiskSettings {
  const time = env.RISKMAP_BRIEF_TIME?.trim() ?? '';
  const m = time.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return {
    briefTime: m ? `${m[1].padStart(2, '0')}:${m[2]}` : '18:00',
    tzOffsetMin: num(env.RISKMAP_TZ_OFFSET_MIN, (n) => Math.abs(n) <= 14 * 60, 330),
    topShare: num(env.RISKMAP_TOP_SHARE, (n) => n > 0 && n <= 0.2, 0.01),
    refreshDays: num(env.RISKMAP_REFRESH_DAYS, (n) => n >= 1 && n <= 365, DEFAULT_REFRESH_DAYS),
    maxParts: Math.round(num(env.RISKMAP_MAX_PARTS, (n) => n >= 1 && n <= 100, 25)),
    maxForests: Math.round(num(env.RISKMAP_MAX_FORESTS, (n) => n >= 1 && n <= 200, 20)),
    telegramSetup: setup,
  };
}
