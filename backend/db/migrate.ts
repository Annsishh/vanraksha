import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Plain-SQL migrations: backend/db/migrations/NNN_name.sql, applied once each,
// in file order, recorded in schema_migrations. Each file runs in a transaction.
// ---------------------------------------------------------------------------

export interface Queryable { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }
export interface PoolLike extends Queryable { connect: () => Promise<Queryable & { release: () => void }>; end?: () => Promise<void> }

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export function migrationFiles(dir = MIGRATIONS_DIR): { name: string; sql: string }[] {
  return readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort().map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

/** Applies the migrations not yet recorded. Returns the names it applied (empty when up to date). */
export async function migrate(pool: PoolLike, dir = MIGRATIONS_DIR): Promise<string[]> {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name as string));
  const applied: string[] = [];
  for (const file of migrationFiles(dir)) {
    if (done.has(file.name)) continue;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(file.sql);
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file.name]);
      await c.query('COMMIT');
      applied.push(file.name);
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw new Error(`Migration ${file.name} failed: ${(err as Error).message}`);
    } finally {
      c.release();
    }
  }
  return applied;
}
