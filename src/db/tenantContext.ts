import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AppError } from "../errors.js";
import { assertValidSchemaName } from "./schema.js";

export interface TenantContext {
  id: string;
  slug: string;
  name: string;
  schemaName: string;
  timezone: string;
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export async function resolveActiveTenantByToken(
  pool: Pool,
  token: string,
): Promise<TenantContext | null> {
  const tokenHash = hashToken(token);
  const res = await pool.query<{
    id: string;
    slug: string;
    name: string;
    schema_name: string;
    timezone: string;
  }>(
    `SELECT id, slug, name, schema_name, timezone
     FROM public.tenants
     WHERE token_hash = $1 AND status = 'active'
     LIMIT 1`,
    [tokenHash],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  assertValidSchemaName(row.schema_name);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    schemaName: row.schema_name,
    timezone: row.timezone,
  };
}

/**
 * Executes `fn` inside a PostgreSQL transaction whose `search_path` is strictly
 * scoped to the authenticated restaurant's schema (excluding `public`).
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  tenant: TenantContext,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  assertValidSchemaName(tenant.schemaName);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    // Parameterized transaction-local search_path ensures strict schema isolation
    // and automatic reset when the transaction finishes and returns to the pool.
    await client.query(`SELECT set_config('search_path', $1, true)`, [
      tenant.schemaName,
    ]);

    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors if connection already closed
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function requireTenantContext(
  pool: Pool,
  token: string | undefined,
): Promise<TenantContext> {
  if (!token || token.trim().length === 0) {
    throw new AppError("UNAUTHORIZED", "Missing Bearer token", 401);
  }
  const tenant = await resolveActiveTenantByToken(pool, token);
  if (!tenant) {
    throw new AppError(
      "UNAUTHORIZED",
      "Invalid or deactivated restaurant token",
      401,
    );
  }
  return tenant;
}
