import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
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

/** Role of the caller; everyone is an officer while no PIN is configured. */
export function roleOf(cfg: AuthConfig, req: Request): Role {
  if (!cfg.pin) return 'officer';
  return verifyToken(cfg, bearer(req)) ?? 'citizen';
}

export function requireOfficer(cfg: AuthConfig) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (roleOf(cfg, req) === 'officer') { next(); return; }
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
