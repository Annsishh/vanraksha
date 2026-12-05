import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import { issueToken, issueCitizenToken, CITIZEN_HEADER } from '../backend/auth';
import type { ChatModel } from '../backend/assistant/model';
import {
  DEVICE_HEADER, MAX_CONVERSATIONS_PER_OWNER, MAX_MESSAGES_PER_CONVERSATION, MemoryChatHistory, PgChatHistory, deviceIdOf, ownerOf,
  type ChatHistory,
} from '../backend/assistant/history';
import { migrate, type PoolLike } from '../backend/db/migrate';

const NOW = new Date('2026-12-04T12:00:00Z');
const DEV_A = 'dev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEV_B = 'dev_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
let tick = 0;
const clock = () => new Date(NOW.getTime() + (tick++) * 1000);

describe('whose history a request may see', () => {
  it('officers per browser, signed-in citizens per account, visitors per browser, nobody without an id', () => {
    expect(ownerOf('officer', null, DEV_A)).toBe(`officer:${DEV_A}`);
    expect(ownerOf('officer', 'usr_abc123', DEV_A)).toBe(`officer:${DEV_A}`); // officer data never lands in a citizen's history
    expect(ownerOf('citizen', 'usr_abc123', DEV_A)).toBe('user:usr_abc123');
    expect(ownerOf('citizen', 'usr_abc123', null)).toBe('user:usr_abc123');
    expect(ownerOf('citizen', null, DEV_A)).toBe(`anon:${DEV_A}`);
    expect(ownerOf('citizen', null, null)).toBeNull();
    expect(ownerOf('officer', null, null)).toBeNull();
  });

  it('only accepts a long random browser id', () => {
    expect(deviceIdOf(DEV_A)).toBe(DEV_A);
    for (const bad of ['dev_short', 'user:usr_abc123', `${DEV_A}' OR 1=1`, 42, undefined]) expect(deviceIdOf(bad)).toBeNull();
  });
});

/** The same behaviour is required of both stores. */
function historyContract(name: string, make: () => Promise<ChatHistory>) {
  describe(name, () => {
    it('saves a conversation, appends to it, and lists newest first', async () => {
      const h = await make();
      const id = await h.save('anon:x', null, [{ role: 'user', text: 'What needs attention today?', spoken: true }, { role: 'model', text: 'Two alerts.' }], 'en');
      expect(await h.save('anon:x', id, [{ role: 'user', text: 'And Sandur?' }, { role: 'model', text: '1.2 ha', citations: [{ kind: 'alert', id: 'a1', label: 'Sandur' }] }], null)).toBe(id);
      const other = await h.save('anon:x', null, [{ role: 'user', text: 'second chat' }, { role: 'model', text: 'ok' }], 'hi');
      const list = await h.list('anon:x');
      expect(list.map((c) => c.id)).toEqual([other, id]);
      expect(list[1]).toMatchObject({ title: 'What needs attention today?', messages: 4, lang: 'en' });
      const c = (await h.get('anon:x', id))!;
      expect(c.messages.map((m) => m.text)).toEqual(['What needs attention today?', 'Two alerts.', 'And Sandur?', '1.2 ha']);
      expect(c.messages[0].spoken).toBe(true);
      expect(c.messages[1].spoken).toBeUndefined();
      expect(c.messages[3].citations).toEqual([{ kind: 'alert', id: 'a1', label: 'Sandur' }]);
    });

    it('never shows, extends or deletes another owner\'s conversation', async () => {
      const h = await make();
      const id = await h.save('officer:y', null, [{ role: 'user', text: 'dispatch notes?' }, { role: 'model', text: 'secret officer data' }], null);
      expect(await h.get('anon:y', id)).toBeNull();
      expect(await h.list('anon:y')).toEqual([]);
      expect(await h.remove('anon:y', id)).toBe(false);
      const theirs = await h.save('anon:y', id, [{ role: 'user', text: 'hi' }, { role: 'model', text: 'hello' }], null);
      expect(theirs).not.toBe(id); // a stolen id starts a fresh conversation instead
      expect((await h.get('officer:y', id))!.messages).toHaveLength(2);
      expect(await h.remove('officer:y', id)).toBe(true);
      expect(await h.get('officer:y', id)).toBeNull();
    });

    it('starts a new conversation when one is full, and keeps the newest conversations per owner', async () => {
      const h = await make();
      const turn = [{ role: 'user' as const, text: 'q' }, { role: 'model' as const, text: 'a' }];
      let id = await h.save('anon:full', null, turn, null);
      for (let i = 1; i < MAX_MESSAGES_PER_CONVERSATION / 2; i++) expect(await h.save('anon:full', id, turn, null)).toBe(id);
      expect(await h.save('anon:full', id, turn, null)).not.toBe(id);

      const owner = 'anon:many';
      const first = await h.save(owner, null, turn, null);
      for (let i = 0; i < MAX_CONVERSATIONS_PER_OWNER; i++) await h.save(owner, null, turn, null);
      const list = await h.list(owner, 100);
      expect(list).toHaveLength(MAX_CONVERSATIONS_PER_OWNER);
      expect(list.some((c) => c.id === first)).toBe(false);
    });
  });
}

historyContract('MemoryChatHistory', async () => new MemoryChatHistory(clock));

// ── through the API ─────────────────────────────────────────────────────────

describe('chat API saves history for the person asking only', () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); server = undefined; vi.restoreAllMocks(); });

  const model: ChatModel = { async step({ messages }) { return { text: `echo: ${(messages.at(-1) as any).text}`, calls: [] }; } };
  const auth = { pin: '4821', secret: 'test-secret' };

  function start(history: ChatHistory = new MemoryChatHistory(clock)) {
    const app = createApp({ store: new MemoryStore(() => NOW.getTime()), producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth, assistant: { model, history } });
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const officer = issueToken(auth, NOW.getTime(), 'officer').token;
    const citizen = issueCitizenToken(auth, 'usr_meera1', NOW.getTime()).token;
    const h = (o: { device?: string; officer?: boolean; citizen?: boolean }) => ({
      ...(o.device ? { [DEVICE_HEADER]: o.device } : {}),
      ...(o.officer ? { authorization: `Bearer ${officer}` } : {}),
      ...(o.citizen ? { [CITIZEN_HEADER]: citizen } : {}),
    });
    const chat = async (body: object, who: Parameters<typeof h>[0]) =>
      fetch(`${base}/api/assistant/chat`, { method: 'POST', headers: { 'content-type': 'application/json', ...h(who) }, body: JSON.stringify(body) });
    const get = (path: string, who: Parameters<typeof h>[0], method = 'GET') => fetch(`${base}${path}`, { method, headers: h(who) });
    return { chat, get };
  }

  it('returns a conversation id, continues it, and reopens it later with the voice flag', async () => {
    const { chat, get } = start();
    const status = await (await get('/api/assistant/status', { device: DEV_A })).json();
    expect(status.history).toBe('session'); // memory store
    const r1 = await (await chat({ message: 'first', spoken: true }, { device: DEV_A })).json();
    expect(r1).toMatchObject({ reply: 'echo: first', saved: true });
    expect(r1.conversationId).toMatch(/^chat_/);
    const r2 = await (await chat({ message: 'second', conversationId: r1.conversationId }, { device: DEV_A })).json();
    expect(r2.conversationId).toBe(r1.conversationId);

    const list = (await (await get('/api/assistant/conversations', { device: DEV_A })).json()).conversations;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: 'first', messages: 4 });
    const conv = await (await get(`/api/assistant/conversations/${r1.conversationId}`, { device: DEV_A })).json();
    expect(conv.messages.map((m: any) => [m.role, m.text, !!m.spoken])).toEqual([
      ['user', 'first', true], ['model', 'echo: first', false], ['user', 'second', false], ['model', 'echo: second', false],
    ]);
  });

  it('keeps officer chats away from the public view of the same browser, and from other browsers', async () => {
    const { chat, get } = start();
    const officer = await (await chat({ message: 'officer question' }, { device: DEV_A, officer: true })).json();
    const path = `/api/assistant/conversations/${officer.conversationId}`;
    expect((await get(path, { device: DEV_A, officer: true })).status).toBe(200);
    expect((await get(path, { device: DEV_A })).status).toBe(404);              // signed out, same browser
    expect((await get(path, { device: DEV_B, officer: true })).status).toBe(404); // another browser
    expect((await (await get('/api/assistant/conversations', { device: DEV_A })).json()).conversations).toEqual([]);
    expect((await get(path, { device: DEV_A }, 'DELETE')).status).toBe(404);
    expect((await get(path, { device: DEV_A, officer: true })).status).toBe(200); // still there
  });

  it('lets a signed-in citizen see their chats on any browser', async () => {
    const { chat, get } = start();
    const r = await (await chat({ message: 'my question' }, { device: DEV_A, citizen: true })).json();
    const list = (await (await get('/api/assistant/conversations', { device: DEV_B, citizen: true })).json()).conversations;
    expect(list.map((c: any) => c.id)).toEqual([r.conversationId]);
    expect((await (await get('/api/assistant/conversations', { device: DEV_A })).json()).conversations).toEqual([]); // signed out
  });

  it('deletes a conversation for its owner', async () => {
    const { chat, get } = start();
    const r = await (await chat({ message: 'delete me' }, { device: DEV_A })).json();
    expect((await get(`/api/assistant/conversations/${r.conversationId}`, { device: DEV_A }, 'DELETE')).status).toBe(200);
    expect((await get(`/api/assistant/conversations/${r.conversationId}`, { device: DEV_A })).status).toBe(404);
  });

  it('answers without saving when there is no browser id, and rejects a malformed conversation id', async () => {
    const { chat, get } = start();
    const r = await (await chat({ message: 'hello' }, {})).json();
    expect(r).toMatchObject({ reply: 'echo: hello', saved: false, conversationId: null });
    expect((await (await get('/api/assistant/status', {})).json()).history).toBe('off');
    expect((await chat({ message: 'x', conversationId: "chat_1' OR 1=1" }, { device: DEV_A })).status).toBe(400);
    expect((await get('/api/assistant/conversations/nope', { device: DEV_A })).status).toBe(404);
  });

  it('still answers when saving fails (database down)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken: ChatHistory = {
      durable: true,
      save: async () => { throw new Error('connection refused'); },
      list: async () => { throw new Error('connection refused'); },
      get: async () => { throw new Error('connection refused'); },
      remove: async () => { throw new Error('connection refused'); },
    };
    const { chat, get } = start(broken);
    const r = await chat({ message: 'still there?' }, { device: DEV_A });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ reply: 'echo: still there?', saved: false });
    expect((await get('/api/assistant/conversations', { device: DEV_A })).status).toBe(503);
  });
});

// ── real Postgres (skipped, with a note, when not reachable) ────────────────
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://sentree:sentree@127.0.0.1:5433/postgres';
const reachable = await (async () => {
  const c = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); await c.end(); return true; } catch { await c.end().catch(() => {}); return false; }
})();
if (!reachable) console.warn('[assistant_history.test] Postgres not reachable at the test URL — skipping the real-database tests');

describe.skipIf(!reachable)('PgChatHistory (throwaway database)', () => {
  const dbName = `sentree_chat_test_${randomBytes(4).toString('hex')}`;
  let admin: pg.Client;
  const pools: pg.Pool[] = [];

  it('sets up the database', async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
  });

  historyContract('PgChatHistory', async () => {
    const pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`), max: 2 });
    pools.push(pool);
    await migrate(pool as unknown as PoolLike);
    return new PgChatHistory(pool, clock);
  });

  it('drops the throwaway database', async () => {
    for (const p of pools) await p.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });
});
