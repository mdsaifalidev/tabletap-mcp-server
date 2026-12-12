import type { Pool, PoolClient } from "pg";
import { AppError } from "../errors.js";

export const SLUG_REGEX = /^[a-z0-9][a-z0-9_]{1,40}$/;
export const SCHEMA_NAME_REGEX = /^tenant_[a-z0-9][a-z0-9_]{1,40}$/;

export interface TableSeed {
  id: string;
  label: string;
  capacity: number;
}

export const DEFAULT_TABLES: readonly TableSeed[] = [
  { id: "T1", label: "Window 2-Top", capacity: 2 },
  { id: "T2", label: "Patio 2-Top", capacity: 2 },
  { id: "T3", label: "Main 4-Top", capacity: 4 },
  { id: "T4", label: "Booth 4-Top", capacity: 4 },
  { id: "T5", label: "Group 6-Top", capacity: 6 },
];

export function assertValidSlug(slug: string): string {
  if (!SLUG_REGEX.test(slug)) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Slug must be 2-41 lowercase alphanumeric/underscore characters starting with a letter or digit",
      400,
    );
  }
  return slug;
}

export function slugToSchemaName(slug: string): string {
  assertValidSlug(slug);
  return `tenant_${slug}`;
}

export function assertValidSchemaName(schemaName: string): string {
  if (!SCHEMA_NAME_REGEX.test(schemaName)) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid tenant schema name: ${schemaName}`,
      400,
    );
  }
  return schemaName;
}

export function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function assertValidTimezone(timezone: string): string {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return timezone;
  } catch {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid IANA timezone: ${timezone}`,
      400,
    );
  }
}

export async function getBtreeGistSchema(
  poolOrClient: Pool | PoolClient,
): Promise<string | null> {
  const res = await poolOrClient.query<{ nspname: string }>(
    `SELECT n.nspname
     FROM pg_extension e
     JOIN pg_namespace n ON e.extnamespace = n.oid
     WHERE e.extname = 'btree_gist'
     LIMIT 1`,
  );
  return res.rows[0]?.nspname ?? null;
}

export async function isBtreeGistAvailable(poolOrClient: Pool | PoolClient): Promise<boolean> {
  return (await getBtreeGistSchema(poolOrClient)) !== null;
}

/**
 * Ensures the shared control-plane table (`public.tenants`) exists and checks
 * whether `btree_gist` can be enabled for DB-level exclusion constraints.
 */
export async function ensureControlPlane(pool: Pool): Promise<{ btreeGistEnabled: boolean }> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.tenants (
      id UUID PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      schema_name TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      status TEXT NOT NULL CHECK (status IN ('active', 'deactivated', 'purged')) DEFAULT 'active',
      deactivated_at TIMESTAMPTZ,
      purge_after TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_tenants_active_token_hash
    ON public.tenants (token_hash)
    WHERE status = 'active';
  `);

  let btreeGistEnabled = await isBtreeGistAvailable(pool);
  if (!btreeGistEnabled) {
    try {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS btree_gist;`);
      btreeGistEnabled = await isBtreeGistAvailable(pool);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[TableTap] Could not auto-create btree_gist extension (${msg}). ` +
          `Falling back to row-level table locking (SELECT ... FOR UPDATE) for double-booking protection.`,
      );
    }
  }

  return { btreeGistEnabled };
}

/**
 * Provisions an isolated schema with `tables` and `bookings` tables for a single restaurant.
 * Always qualifies DDL identifiers with the validated schema name.
 */
export async function provisionTenantSchema(
  client: PoolClient,
  schemaName: string,
  tables: readonly TableSeed[],
  useGistExclusion: boolean,
): Promise<void> {
  assertValidSchemaName(schemaName);
  const qSchema = quoteIdent(schemaName);

  await client.query(`CREATE SCHEMA IF NOT EXISTS ${qSchema};`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${qSchema}.tables (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      capacity INTEGER NOT NULL CHECK (capacity > 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${qSchema}.bookings (
      id UUID PRIMARY KEY,
      table_id TEXT NOT NULL REFERENCES ${qSchema}.tables(id) ON DELETE RESTRICT,
      guest_name TEXT NOT NULL CHECK (length(trim(guest_name)) > 0),
      party_size INTEGER NOT NULL CHECK (party_size > 0),
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')) DEFAULT 'confirmed',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      cancelled_at TIMESTAMPTZ,
      CHECK (ends_at > starts_at)
    );
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_bookings_starts_at_status
    ON ${qSchema}.bookings (starts_at, status);
  `);

  if (useGistExclusion) {
    const extSchema = await getBtreeGistSchema(client);
    await client.query(`SAVEPOINT sp_gist_constraint;`);
    try {
      if (extSchema) {
        await client.query(
          `SELECT set_config('search_path', $1, true)`,
          [`${schemaName}, ${extSchema}, public`],
        );
      }
      await client.query(`
        ALTER TABLE ${qSchema}.bookings
        ADD CONSTRAINT no_overlapping_confirmed_bookings
        EXCLUDE USING gist (
          table_id WITH =,
          tstzrange(starts_at, ends_at, '[)') WITH &&
        )
        WHERE (status = 'confirmed');
      `);
      await client.query(`RELEASE SAVEPOINT sp_gist_constraint;`);
    } catch (err: unknown) {
      await client.query(`ROLLBACK TO SAVEPOINT sp_gist_constraint;`);
      await client.query(`RELEASE SAVEPOINT sp_gist_constraint;`);
      const pgErr = err as { code?: string; message?: string };
      // 42710 = duplicate_object (constraint already exists)
      if (pgErr.code !== "42710") {
        console.warn(
          `[TableTap] Could not attach GiST exclusion constraint on ${schemaName}.bookings (${pgErr.message ?? pgErr.code}); continuing with row-level lock guard.`,
        );
      }
    }
  }

  for (const table of tables) {
    await client.query(
      `INSERT INTO ${qSchema}.tables (id, label, capacity)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [table.id, table.label, table.capacity],
    );
  }
}
