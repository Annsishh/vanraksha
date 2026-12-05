import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import type { Request, Response, NextFunction } from 'express';

// ---------------------------------------------------------------------------
// Two roles. Citizens (anyone) can scan, watch, browse and file reports.
// Officers (who know OFFICER_PIN) can delete watches/regions/boundaries,
// upload legal boundaries, send test alerts and record field verification —
// the actions that change what the system believes or who gets paged.
//
// Tokens are HMAC-signed "role.expiry" strings, so any server holding
// AUTH_SECRET can check them without a session store. With OFFICER_PIN
// unset the API runs open (development) and /api/health says so.
// ---------------------------------------------------------------------------

export type Role = 'officer' | 'citizen';
export const TOKEN_TTL_HOURS = 12;
/** Failed logins allowed per IP per minute. */
export const LOGIN_ATTEMPTS_PER_MIN = 5;

export interface AuthConfig {
  pin: string | null;
  secret: string;
}

export function authConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const pin = env.OFFICER_PIN?.trim() || null;
  return { pin, secret: env.AUTH_SECRET?.trim() || randomBytes(32).toString('hex') };
}

const sign = (payload: string, secret: string) => createHmac('sha256', secret).update(payload).digest('base64url');

export function issueToken(cfg: AuthConfig, now = Date.now(), role: Role = 'officer'): { token: string; expiresAt: string } {
  const exp = now + TOKEN_TTL_HOURS * 3600e3;
  const payload = `${role}.${exp}`;
  return { token: `${payload}.${sign(payload, cfg.secret)}`, expiresAt: new Date(exp).toISOString() };
}

// ── Citizen accounts ─────────────────────────────────────────────────────────
// Citizens sign in to see their own reports. Their token is "citizen:<userId>.exp.sig"
// (same HMAC scheme) and travels in the X-Citizen-Token header, so an officer
// signed in on the same browser keeps their officer token untouched.

export const CITIZEN_TOKEN_TTL_DAYS = 30;
export const CITIZEN_HEADER = 'x-citizen-token';
const USER_ID = /^usr_[a-z0-9]{6,24}$/;

export function issueCitizenToken(cfg: AuthConfig, userId: string, now = Date.now()): { token: string; expiresAt: string } {
  if (!USER_ID.test(userId)) throw new Error('invalid user id');
  const exp = now + CITIZEN_TOKEN_TTL_DAYS * 24 * 3600e3;
  const payload = `citizen:${userId}.${exp}`;
  return { token: `${payload}.${sign(payload, cfg.secret)}`, expiresAt: new Date(exp).toISOString() };
}

/** User id inside a valid, unexpired citizen token; null otherwise. */
export function verifyCitizenToken(cfg: AuthConfig, token: string | undefined | null, now = Date.now()): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [subject, exp, sig] = parts;
  const expected = sign(`${subject}.${exp}`, cfg.secret);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (!(Number(exp) > now)) return null;
  const m = subject.match(/^citizen:(usr_[a-z0-9]{6,24})$/);
  return m ? m[1] : null;
}

/** Signed-in citizen's user id for this request, if any. `now` is the app clock (tests use a fixed one). */
export function citizenOf(cfg: AuthConfig, req: Request, now = Date.now()): string | null {
  const h = req.headers[CITIZEN_HEADER];
  return verifyCitizenToken(cfg, Array.isArray(h) ? h[0] : h, now);
}

/** "scrypt$<salt>$<hash>" — salted, slow on purpose. */
export function hashPassword(password: string, salt = randomBytes(16).toString('hex')): string {
  return `scrypt$${salt}$${scryptSync(password, salt, 32).toString('hex')}`;
}

export function passwordMatches(stored: string, password: unknown): boolean {
  if (typeof password !== 'string') return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const a = Buffer.from(scryptSync(password, salt, 32).toString('hex')), b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Phone (Indian 10-digit, optional +91/0) → digits; email → lower-case; else null. */
export function normalizeLogin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 120) return v.toLowerCase();
  const digits = v.replace(/[\s-]/g, '').replace(/^(\+91|0091|0)/, '');
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** "98•••••210" / "a•••@gmail.com" — shown back to the user, never the full login. */
export function maskLogin(login: string): string {
  if (login.includes('@')) {
    const [u, d] = login.split('@');
    return `${u[0]}•••@${d}`;
  }
  return `${login.slice(0, 2)}•••••${login.slice(-3)}`;
}

export function verifyToken(cfg: AuthConfig, token: string | undefined | null, now = Date.now()): Role | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [role, exp, sig] = parts;
  const expected = sign(`${role}.${exp}`, cfg.secret);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (!(Number(exp) > now)) return null;
  return role === 'officer' ? 'officer' : null;
}

/** Constant-time PIN comparison. */
export function pinMatches(cfg: AuthConfig, pin: unknown): boolean {
  if (!cfg.pin || typeof pin !== 'string') return false;
  const a = Buffer.from(sign(pin, cfg.secret)), b = Buffer.from(sign(cfg.pin, cfg.secret));
  return timingSafeEqual(a, b);
}

export const bearer = (req: Request) => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
};

/**
 * Role of the caller; everyone is an officer while no PIN is configured.
 * `now` must be the same clock the token was issued with (the app's), or a
 * token issued on a test clock "expires" when the real date moves on.
 */
export function roleOf(cfg: AuthConfig, req: Request, now = Date.now()): Role {
  if (!cfg.pin) return 'officer';
  return verifyToken(cfg, bearer(req), now) ?? 'citizen';
}

export function requireOfficer(cfg: AuthConfig, now: () => number = Date.now) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (roleOf(cfg, req, now()) === 'officer') { next(); return; }
    res.status(401).json({ error: 'Officer sign-in required for this action' });
  };
}

/** Sliding one-minute window of failed attempts per key (IP). */
export class LoginLimiter {
  private attempts = new Map<string, number[]>();
  constructor(private limit = LOGIN_ATTEMPTS_PER_MIN, private now: () => number = Date.now) {}
  blocked(key: string) {
    const t = this.now();
    const recent = (this.attempts.get(key) ?? []).filter((x) => t - x < 60e3);
    this.attempts.set(key, recent);
    return recent.length >= this.limit;
  }
  fail(key: string) { this.attempts.set(key, [...(this.attempts.get(key) ?? []), this.now()]); }
  reset(key: string) { this.attempts.delete(key); }
}
