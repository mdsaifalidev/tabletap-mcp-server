import crypto from "node:crypto";
import type { Pool } from "pg";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import {
  DEFAULT_TABLES,
  assertValidSchemaName,
  assertValidSlug,
  assertValidTimezone,
  provisionTenantSchema,
  quoteIdent,
  slugToSchemaName,
  type TableSeed,
} from "../db/schema.js";
import { hashToken } from "../db/tenantContext.js";

export interface TenantSummary {
  id: string;
  slug: string;
  name: string;
  schemaName: string;
  timezone: string;
  status: "active" | "deactivated" | "purged";
  deactivatedAt: string | null;
  purgeAfter: string | null;
  createdAt: string;
}

export interface CreateRestaurantInput {
  slug: string;
  name: string;
  timezone?: string;
  token?: string;
  tables?: readonly TableSeed[];
}

export interface CreateRestaurantResult {
  tenant: TenantSummary;
  token: string;
  tables: readonly TableSeed[];
}

interface TenantRow {
  id: string;
  slug: string;
  name: string;
  schema_name: string;
  timezone: string;
  status: "active" | "deactivated" | "purged";
  deactivated_at: Date | null;
  purge_after: Date | null;
  created_at: Date;
}

function mapTenantRow(row: TenantRow): TenantSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    schemaName: row.schema_name,
    timezone: row.timezone,
    status: row.status,
    deactivatedAt: row.deactivated_at ? row.deactivated_at.toISOString() : null,
    purgeAfter: row.purge_after ? row.purge_after.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

function generateRestaurantToken(slug: string): string {
  return `tt_${slug}_${crypto.randomBytes(16).toString("hex")}`;
}

export async function listRestaurants(pool: Pool): Promise<TenantSummary[]> {
  const res = await pool.query<TenantRow>(
    `SELECT id, slug, name, schema_name, timezone, status, deactivated_at, purge_after, created_at
     FROM public.tenants
     ORDER BY created_at ASC`,
  );
  return res.rows.map(mapTenantRow);
}

export async function createRestaurant(
  pool: Pool,
  input: CreateRestaurantInput,
  useGistExclusion: boolean,
): Promise<CreateRestaurantResult> {
  const slug = assertValidSlug(input.slug.trim());
  const name = input.name.trim();
  if (!name || name.length > 120) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Restaurant name must be between 1 and 120 characters",
      400,
    );
  }

  const timezone = assertValidTimezone((input.timezone ?? "UTC").trim());
  const schemaName = slugToSchemaName(slug);
  const rawToken = (input.token ?? generateRestaurantToken(slug)).trim();
  if (rawToken.length < 8) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Token must be at least 8 characters long",
      400,
    );
  }

  const rawTables =
    input.tables && input.tables.length > 0 ? input.tables : DEFAULT_TABLES;
  const seenTableIds = new Set<string>();
  const tables: TableSeed[] = rawTables.map((t) => {
    const id = t.id.trim();
    const label = t.label.trim();
    if (!id || !label || !Number.isInteger(t.capacity) || t.capacity <= 0) {
      throw new AppError(
        "VALIDATION_ERROR",
        "Each table must have a non-empty id, label, and positive integer capacity",
        400,
      );
    }
    if (seenTableIds.has(id)) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Duplicate table id '${id}' in tables list`,
        400,
      );
    }
    seenTableIds.add(id);
    return { id, label, capacity: t.capacity };
  });

  const tokenHash = hashToken(rawToken);
  const id = crypto.randomUUID();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const insertRes = await client.query<TenantRow>(
      `INSERT INTO public.tenants (id, slug, name, schema_name, token_hash, timezone, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       RETURNING id, slug, name, schema_name, timezone, status, deactivated_at, purge_after, created_at`,
      [id, slug, name, schemaName, tokenHash, timezone],
    );

    await provisionTenantSchema(client, schemaName, tables, useGistExclusion);
    await client.query("COMMIT");

    const row = insertRes.rows[0];
    if (!row) {
      throw new Error("Failed to insert restaurant record");
    }

    return {
      tenant: mapTenantRow(row),
      token: rawToken,
      tables,
    };
  } catch (err: unknown) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback error
    }
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr.code === "23505") {
      throw new AppError(
        "CONFLICT",
        `A restaurant with slug '${slug}' or that token already exists`,
        409,
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function deactivateRestaurant(
  pool: Pool,
  slugInput: string,
): Promise<TenantSummary> {
  const slug = assertValidSlug(slugInput.trim());

  const res = await pool.query<TenantRow>(
    `UPDATE public.tenants
     SET status = 'deactivated',
         deactivated_at = NOW(),
         purge_after = NOW() + INTERVAL '30 days',
         updated_at = NOW()
     WHERE slug = $1 AND status = 'active'
     RETURNING id, slug, name, schema_name, timezone, status, deactivated_at, purge_after, created_at`,
    [slug],
  );

  const updated = res.rows[0];
  if (updated) {
    return mapTenantRow(updated);
  }

  const existing = await pool.query<{ status: string }>(
    `SELECT status FROM public.tenants WHERE slug = $1`,
    [slug],
  );
  if (!existing.rows[0]) {
    throw new AppError("NOT_FOUND", `Restaurant '${slug}' not found`, 404);
  }
  throw new AppError(
    "INVALID_STATE",
    `Restaurant '${slug}' is already ${existing.rows[0].status}`,
    409,
  );
}

export async function purgeRestaurant(
  pool: Pool,
  slugInput: string,
  force = false,
): Promise<TenantSummary> {
  const slug = assertValidSlug(slugInput.trim());
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const res = await client.query<TenantRow>(
      `SELECT id, slug, name, schema_name, timezone, status, deactivated_at, purge_after, created_at
       FROM public.tenants
       WHERE slug = $1
       FOR UPDATE`,
      [slug],
    );

    const tenant = res.rows[0];
    if (!tenant) {
      throw new AppError("NOT_FOUND", `Restaurant '${slug}' not found`, 404);
    }
    if (tenant.status === "purged") {
      throw new AppError(
        "INVALID_STATE",
        `Restaurant '${slug}' has already been purged`,
        409,
      );
    }
    if (tenant.status === "active" && !force) {
      throw new AppError(
        "INVALID_STATE",
        `Restaurant '${slug}' is still active. Deactivate it first or pass ?force=true to purge immediately.`,
        409,
      );
    }

    assertValidSchemaName(tenant.schema_name);
    await client.query(
      `DROP SCHEMA IF EXISTS ${quoteIdent(tenant.schema_name)} CASCADE`,
    );

    const updateRes = await client.query<TenantRow>(
      `UPDATE public.tenants
       SET status = 'purged',
           deactivated_at = COALESCE(deactivated_at, NOW()),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, slug, name, schema_name, timezone, status, deactivated_at, purge_after, created_at`,
      [tenant.id],
    );

    await client.query("COMMIT");
    const updated = updateRes.rows[0];
    if (!updated) {
      throw new Error("Failed to mark tenant as purged");
    }
    return mapTenantRow(updated);
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function seedDefaultRestaurants(
  pool: Pool,
  config: Pick<AppConfig, "SEED_BISTRO_AURORA_TOKEN" | "SEED_SAKURA_TABLE_TOKEN">,
  useGistExclusion: boolean,
): Promise<void> {
  const defaults: CreateRestaurantInput[] = [
    {
      slug: "bistro_aurora",
      name: "Aurora Bistro",
      timezone: "America/New_York",
      token: config.SEED_BISTRO_AURORA_TOKEN,
      tables: DEFAULT_TABLES,
    },
    {
      slug: "sakura_table",
      name: "Sakura Table",
      timezone: "Asia/Tokyo",
      token: config.SEED_SAKURA_TABLE_TOKEN,
      tables: [
        { id: "T1", label: "Counter 2-Top", capacity: 2 },
        { id: "T2", label: "Window 2-Top", capacity: 2 },
        { id: "T3", label: "Tatami 4-Top", capacity: 4 },
        { id: "T4", label: "Private 6-Top", capacity: 6 },
        { id: "T5", label: "Chef Table 8-Top", capacity: 8 },
      ],
    },
  ];

  for (const item of defaults) {
    const existing = await pool.query<{ id: string }>(
      `SELECT id FROM public.tenants WHERE slug = $1`,
      [item.slug],
    );
    if (!existing.rows[0]) {
      await createRestaurant(pool, item, useGistExclusion);
    }
  }
}
