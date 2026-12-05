import { randomBytes } from 'node:crypto';
import type { Role } from '../auth';
import type { Queryable } from '../db/migrate';
import type { Citation } from './tools';

// ---------------------------------------------------------------------------
// Saved chat history for the assistant. Postgres when DATABASE_URL is set,
// otherwise kept in memory (lost on restart; /status says which).
//
// Privacy: a conversation is only ever read through its `owner`, worked out on
// the server from who is asking (see ownerOf). Officer answers contain
// officer-only data, so an officer's chats are kept apart from the same
// browser's public chats and are only readable with an officer sign-in.
// ---------------------------------------------------------------------------

export const DEVICE_HEADER = 'x-assistant-device';
const DEVICE_ID = /^dev_[A-Za-z0-9_-]{20,64}$/;
const CONVERSATION_ID = /^chat_[a-f0-9]{24}$/;

export const MAX_CONVERSATIONS_PER_OWNER = 50;
export const MAX_MESSAGES_PER_CONVERSATION = 200;
export const TITLE_CHARS = 80;

export interface StoredMessage { role: 'user' | 'model'; text: string; citations?: Citation[]; spoken?: boolean; at: string }
export type NewMessage = Omit<StoredMessage, 'at'>;
export interface ConversationSummary { id: string; title: string; lang: string | null; createdAt: string; updatedAt: string; messages: number }
export interface Conversation { conversation: ConversationSummary; messages: StoredMessage[] }

export interface ChatHistory {
  /** True when history survives a server restart (Postgres). */
  readonly durable: boolean;
  /** Appends turns to the owner's conversation (a new one when `id` is null, not theirs, or full); returns its id. */
  save(owner: string, id: string | null, turns: NewMessage[], lang: string | null): Promise<string>;
  list(owner: string, limit?: number): Promise<ConversationSummary[]>;
  get(owner: string, id: string): Promise<Conversation | null>;
  /** Deletes the conversation and its messages; false when it isn't the owner's. */
  remove(owner: string, id: string): Promise<boolean>;
}

/** The browser's random chat id, or null when missing/malformed. */
export function deviceIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && DEVICE_ID.test(raw) ? raw : null;
}

export const isConversationId = (v: unknown): v is string => typeof v === 'string' && CONVERSATION_ID.test(v);
export const newConversationId = () => `chat_${randomBytes(12).toString('hex')}`;

/**
 * Whose history this request may read and write. Null = nothing is saved.
 * Officers: per browser, never shared with the public view of the same browser.
 * Signed-in citizens: per account. Anyone else: per browser.
 */
export function ownerOf(role: Role, citizenId: string | null, deviceId: string | null): string | null {
  if (role === 'officer') return deviceId ? `officer:${deviceId}` : null;
  if (citizenId) return `user:${citizenId}`;
  return deviceId ? `anon:${deviceId}` : null;
}

export const titleFrom = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 1)}…` : t;
};

// ── in memory (no Postgres, and tests) ─────────────────────────────────────

export class MemoryChatHistory implements ChatHistory {
  readonly durable = false;
  private convs = new Map<string, { owner: string; summary: ConversationSummary; messages: StoredMessage[] }>();
  constructor(private now: () => Date = () => new Date()) {}

  async save(owner: string, id: string | null, turns: NewMessage[], lang: string | null): Promise<string> {
    const at = this.now().toISOString();
    let c = id ? this.convs.get(id) : undefined;
    if (!c || c.owner !== owner || c.messages.length + turns.length > MAX_MESSAGES_PER_CONVERSATION) {
      const first = turns.find((t) => t.role === 'user')?.text ?? turns[0]?.text ?? '';
      c = { owner, summary: { id: newConversationId(), title: titleFrom(first), lang, createdAt: at, updatedAt: at, messages: 0 }, messages: [] };
      this.convs.set(c.summary.id, c);
    }
    c.messages.push(...turns.map((t) => ({ ...t, at })));
    c.summary = { ...c.summary, updatedAt: at, messages: c.messages.length, lang: lang ?? c.summary.lang };
    // keep the newest MAX_CONVERSATIONS_PER_OWNER per owner
    const mine = [...this.convs.values()].filter((x) => x.owner === owner).sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt));
    for (const old of mine.slice(MAX_CONVERSATIONS_PER_OWNER)) this.convs.delete(old.summary.id);
    return c.summary.id;
  }

  async list(owner: string, limit = 30) {
    return [...this.convs.values()].filter((c) => c.owner === owner).map((c) => c.summary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }

  async get(owner: string, id: string) {
    const c = this.convs.get(id);
    return c && c.owner === owner ? { conversation: c.summary, messages: [...c.messages] } : null;
  }

  async remove(owner: string, id: string) {
    const c = this.convs.get(id);
    if (!c || c.owner !== owner) return false;
    this.convs.delete(id);
    return true;
  }
}

// ── Postgres ───────────────────────────────────────────────────────────────

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
const summaryOf = (r: any): ConversationSummary => ({
  id: r.id, title: r.title, lang: r.lang ?? null, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), messages: Number(r.messages ?? 0),
});

export class PgChatHistory implements ChatHistory {
  readonly durable = true;
  constructor(private db: Queryable, private now: () => Date = () => new Date()) {}

  async save(owner: string, id: string | null, turns: NewMessage[], lang: string | null): Promise<string> {
    const at = this.now().toISOString();
    let convId: string | null = null;
    if (id && isConversationId(id)) {
      const r = await this.db.query(
        `SELECT c.id, (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id) AS n
         FROM assistant_conversations c WHERE c.id = $1 AND c.owner = $2`, [id, owner]);
      if (r.rows[0] && r.rows[0].n + turns.length <= MAX_MESSAGES_PER_CONVERSATION) convId = id;
    }
    if (!convId) {
      convId = newConversationId();
      const first = turns.find((t) => t.role === 'user')?.text ?? turns[0]?.text ?? '';
      await this.db.query(
        'INSERT INTO assistant_conversations (id, owner, title, lang, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$5)',
        [convId, owner, titleFrom(first), lang, at]);
    }
    for (const t of turns) {
      await this.db.query(
        'INSERT INTO assistant_messages (conversation_id, role, text, citations, spoken, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [convId, t.role, t.text, t.citations?.length ? JSON.stringify(t.citations) : null, !!t.spoken, at]);
    }
    await this.db.query('UPDATE assistant_conversations SET updated_at = $2, lang = COALESCE($3, lang) WHERE id = $1', [convId, at, lang]);
    await this.db.query(
      `DELETE FROM assistant_conversations WHERE owner = $1 AND id NOT IN
         (SELECT id FROM assistant_conversations WHERE owner = $1 ORDER BY updated_at DESC LIMIT $2)`,
      [owner, MAX_CONVERSATIONS_PER_OWNER]);
    return convId;
  }

  async list(owner: string, limit = 30) {
    const r = await this.db.query(
      `SELECT c.*, (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id) AS messages
       FROM assistant_conversations c WHERE c.owner = $1 ORDER BY c.updated_at DESC LIMIT $2`, [owner, limit]);
    return r.rows.map(summaryOf);
  }

  async get(owner: string, id: string) {
    if (!isConversationId(id)) return null;
    const c = await this.db.query(
      `SELECT c.*, (SELECT count(*)::int FROM assistant_messages m WHERE m.conversation_id = c.id) AS messages
       FROM assistant_conversations c WHERE c.id = $1 AND c.owner = $2`, [id, owner]);
    if (!c.rows[0]) return null;
    const m = await this.db.query('SELECT role, text, citations, spoken, created_at FROM assistant_messages WHERE conversation_id = $1 ORDER BY id', [id]);
    return {
      conversation: summaryOf(c.rows[0]),
      messages: m.rows.map((r): StoredMessage => ({
        role: r.role, text: r.text, at: iso(r.created_at),
        ...(r.citations ? { citations: typeof r.citations === 'string' ? JSON.parse(r.citations) : r.citations } : {}),
        ...(r.spoken ? { spoken: true } : {}),
      })),
    };
  }

  async remove(owner: string, id: string) {
    if (!isConversationId(id)) return false;
    const r = await this.db.query('DELETE FROM assistant_conversations WHERE id = $1 AND owner = $2', [id, owner]);
    return (r.rowCount ?? 0) > 0;
  }
}
