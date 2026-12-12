import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import dotenv from "dotenv";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPool } from "../../src/db/pool.js";
import { ensureControlPlane, quoteIdent } from "../../src/db/schema.js";
import {
  resolveActiveTenantByToken,
  withTenantTransaction,
} from "../../src/db/tenantContext.js";
import { createRestaurant } from "../../src/services/tenants.js";

dotenv.config();

const HAS_DATABASE_URL = Boolean(process.env.DATABASE_URL?.trim());

function parseToolJson<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as T;
}

describe.skipIf(!HAS_DATABASE_URL)("TableTap MCP Server integration", () => {
  const runId = Date.now().toString(36);
  const adminKey = "integration-test-admin-key";

  const slugA = `test_a_${runId}`;
  const slugB = `test_b_${runId}`;
  const slugC = `test_c_${runId}`;
  const tokenA = `tok_a_${runId}_secret`;
  const tokenB = `tok_b_${runId}_secret`;

  let pool: Pool;
  let httpServer: Server;
  let baseUrl: string;
  let btreeGistEnabled = false;

  const createdSlugs: string[] = [slugA, slugB, slugC];

  async function connectMcp(token: string): Promise<Client> {
    const client = new Client({ name: "integration-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });
    await client.connect(transport);
    return client;
  }

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL!;
    const ssl = process.env.DATABASE_SSL !== "false";
    const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === "true";

    pool = createPool({
      DATABASE_URL: databaseUrl,
      DATABASE_SSL: ssl,
      DATABASE_SSL_REJECT_UNAUTHORIZED: rejectUnauthorized,
    });

    const cp = await ensureControlPlane(pool);
    btreeGistEnabled = cp.btreeGistEnabled;

    await createRestaurant(
      pool,
      {
        slug: slugA,
        name: "Test Bistro A",
        timezone: "America/New_York",
        token: tokenA,
      },
      btreeGistEnabled,
    );

    await createRestaurant(
      pool,
      {
        slug: slugB,
        name: "Test Sushi B",
        timezone: "Asia/Tokyo",
        token: tokenB,
      },
      btreeGistEnabled,
    );

    const app = createApp({
      pool,
      config: { ADMIN_API_KEY: adminKey },
      btreeGistEnabled,
    });

    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    for (const slug of createdSlugs) {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(`tenant_${slug}`)} CASCADE`);
        await pool.query(`DELETE FROM public.tenants WHERE slug = $1`, [slug]);
      } catch {
        // Ignore cleanup errors
      }
    }

    await new Promise<void>((resolve) => {
      if (!httpServer) {
        resolve();
        return;
      }
      httpServer.close(() => resolve());
    });
    await pool.end();
  });

  it("rejects missing or invalid tokens on /mcp", async () => {
    const missingRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(missingRes.status).toBe(401);

    const invalidRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer totally_invalid_token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(invalidRes.status).toBe(401);
  });

  it("binds PostgreSQL search_path strictly to the tenant schema without public", async () => {
    const tenantA = await resolveActiveTenantByToken(pool, tokenA);
    expect(tenantA).not.toBeNull();

    const result = await withTenantTransaction(pool, tenantA!, async (client) => {
      const schemaRes = await client.query<{ current_schema: string; search_path: string }>(
        `SELECT current_schema() AS current_schema, current_setting('search_path') AS search_path`,
      );
      return schemaRes.rows[0];
    });

    expect(result?.current_schema).toBe(`tenant_${slugA}`);
    expect(result?.search_path).toBe(`tenant_${slugA}`);
    expect(result?.search_path).not.toContain("public");
  });

  it("enforces complete tenant isolation between restaurant A and restaurant B", async () => {
    const clientA = await connectMcp(tokenA);
    const clientB = await connectMcp(tokenB);

    try {
      const toolsResult = await clientA.listTools();
      expect(toolsResult.tools.map((t) => t.name).sort()).toEqual([
        "cancel_booking",
        "create_booking",
        "list_bookings",
      ]);

      const createRes = await clientA.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Secret Guest A",
          party_size: 2,
          starts_at: "2026-09-10T18:00:00Z",
        },
      });
      expect(createRes.isError).toBeFalsy();
      const created = parseToolJson<{ booking: { id: string } }>(createRes);

      const listA = parseToolJson<{ bookings: Array<{ id: string; guestName: string }> }>(
        await clientA.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-10" },
        }),
      );
      expect(listA.bookings.some((b) => b.id === created.booking.id)).toBe(true);

      // Restaurant B cannot see Restaurant A's booking on either 2026-09-10 or 2026-09-11
      const listB1 = parseToolJson<{ bookings: Array<{ id: string }> }>(
        await clientB.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-10" },
        }),
      );
      const listB2 = parseToolJson<{ bookings: Array<{ id: string }> }>(
        await clientB.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-11" },
        }),
      );
      expect(listB1.bookings).toHaveLength(0);
      expect(listB2.bookings).toHaveLength(0);

      // Restaurant B cannot cancel Restaurant A's booking
      const crossCancel = await clientB.callTool({
        name: "cancel_booking",
        arguments: { booking_id: created.booking.id },
      });
      expect(crossCancel.isError).toBe(true);
      const errBody = parseToolJson<{ error: { code: string } }>(crossCancel);
      expect(errBody.error.code).toBe("BOOKING_NOT_FOUND");
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it("prevents double booking under 15 parallel requests", async () => {
    const clients = await Promise.all(
      Array.from({ length: 15 }, () => connectMcp(tokenA)),
    );

    try {
      const results = await Promise.all(
        clients.map((client, idx) =>
          client.callTool({
            name: "create_booking",
            arguments: {
              table_id: "T3",
              guest_name: `Concurrent Guest ${idx + 1}`,
              party_size: 4,
              starts_at: "2026-09-12T19:00:00",
            },
          }),
        ),
      );

      const successes = results.filter((r) => !r.isError);
      const failures = results.filter((r) => r.isError);

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(14);

      for (const fail of failures) {
        const body = parseToolJson<{ error: { code: string } }>(fail);
        expect(body.error.code).toBe("SLOT_UNAVAILABLE");
      }
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it("enforces 2-hour windows, back-to-back slots, capacity limits, and cancel + re-book", async () => {
    const client = await connectMcp(tokenB);

    try {
      // Capacity check: T1 holds 2, party_size 3 must fail
      const overCap = await client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Big Party",
          party_size: 3,
          starts_at: "2026-09-15T18:00:00",
        },
      });
      expect(overCap.isError).toBe(true);
      expect(parseToolJson<{ error: { code: string } }>(overCap).error.code).toBe(
        "CAPACITY_EXCEEDED",
      );

      // Book 18:00 - 20:00
      const first = await client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "First Guest",
          party_size: 2,
          starts_at: "2026-09-15T18:00:00",
        },
      });
      expect(first.isError).toBeFalsy();
      const firstId = parseToolJson<{ booking: { id: string } }>(first).booking.id;

      // Overlapping 19:00 - 21:00 must fail
      const overlap = await client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Overlap Guest",
          party_size: 2,
          starts_at: "2026-09-15T19:00:00",
        },
      });
      expect(overlap.isError).toBe(true);
      expect(parseToolJson<{ error: { code: string } }>(overlap).error.code).toBe(
        "SLOT_UNAVAILABLE",
      );

      // Back-to-back 20:00 - 22:00 must succeed
      const backToBack = await client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Second Seating",
          party_size: 2,
          starts_at: "2026-09-15T20:00:00",
        },
      });
      expect(backToBack.isError).toBeFalsy();

      // Cancel first booking -> hidden from default list, visible with include_cancelled, frees slot
      const cancelRes = await client.callTool({
        name: "cancel_booking",
        arguments: { booking_id: firstId },
      });
      expect(cancelRes.isError).toBeFalsy();

      const activeList = parseToolJson<{ bookings: Array<{ id: string }> }>(
        await client.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-15" },
        }),
      );
      expect(activeList.bookings.some((b) => b.id === firstId)).toBe(false);

      const allList = parseToolJson<{ bookings: Array<{ id: string; status: string }> }>(
        await client.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-15", include_cancelled: true },
        }),
      );
      expect(
        allList.bookings.find((b) => b.id === firstId)?.status,
      ).toBe("cancelled");

      // Re-booking 18:00 now succeeds
      const rebook = await client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Replacement Guest",
          party_size: 2,
          starts_at: "2026-09-15T18:00:00",
        },
      });
      expect(rebook.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  it("adds a new restaurant without restart, then deactivates and purges it", async () => {
    const onboardRes = await fetch(`${baseUrl}/admin/restaurants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Key": adminKey,
      },
      body: JSON.stringify({
        slug: slugC,
        name: "Cafe Luna Dynamic",
        timezone: "Europe/London",
      }),
    });
    expect(onboardRes.status).toBe(201);
    const onboardBody = (await onboardRes.json()) as {
      tenant: { schemaName: string; status: string };
      token: string;
    };
    expect(onboardBody.tenant.schemaName).toBe(`tenant_${slugC}`);

    // Immediately usable over MCP without restarting the server
    const clientC = await connectMcp(onboardBody.token);
    try {
      const bookRes = await clientC.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T1",
          guest_name: "Dynamic Guest",
          party_size: 2,
          starts_at: "2026-10-01T19:00:00",
        },
      });
      expect(bookRes.isError).toBeFalsy();
    } finally {
      await clientC.close();
    }

    // Soft-deactivate: token is revoked immediately while schema remains retained
    const deactRes = await fetch(`${baseUrl}/admin/restaurants/${slugC}/deactivate`, {
      method: "POST",
      headers: { "X-Admin-Key": adminKey },
    });
    expect(deactRes.status).toBe(200);

    const rejectedRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${onboardBody.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(rejectedRes.status).toBe(401);

    const retainedCheck = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1) AS exists`,
      [`tenant_${slugC}`],
    );
    expect(retainedCheck.rows[0]?.exists).toBe(true);

    // Explicit purge drops the schema completely
    const purgeRes = await fetch(`${baseUrl}/admin/restaurants/${slugC}/purge`, {
      method: "DELETE",
      headers: { "X-Admin-Key": adminKey },
    });
    expect(purgeRes.status).toBe(200);

    const droppedCheck = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1) AS exists`,
      [`tenant_${slugC}`],
    );
    expect(droppedCheck.rows[0]?.exists).toBe(false);
  });

  it("filters list_bookings across UTC midnight using the restaurant timezone", async () => {
    const clientA = await connectMcp(tokenA); // America/New_York (EDT = UTC-4 in Sept)
    try {
      // 2026-09-10 22:00 EDT == 2026-09-11 02:00 UTC
      const createRes = await clientA.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T2",
          guest_name: "Late Dinner Guest",
          party_size: 2,
          starts_at: "2026-09-10T22:00:00-04:00",
        },
      });
      expect(createRes.isError).toBeFalsy();
      const createdId = parseToolJson<{ booking: { id: string } }>(createRes).booking.id;

      const sept10 = parseToolJson<{ bookings: Array<{ id: string }> }>(
        await clientA.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-10" },
        }),
      );
      const sept11 = parseToolJson<{ bookings: Array<{ id: string }> }>(
        await clientA.callTool({
          name: "list_bookings",
          arguments: { date: "2026-09-11" },
        }),
      );

      expect(sept10.bookings.some((b) => b.id === createdId)).toBe(true);
      expect(sept11.bookings.some((b) => b.id === createdId)).toBe(false);
    } finally {
      await clientA.close();
    }
  });

  it("rejects parallel partial overlaps while allowing parallel different-table bookings", async () => {
    const [c1, c2, c3, c4] = await Promise.all([
      connectMcp(tokenA),
      connectMcp(tokenA),
      connectMcp(tokenA),
      connectMcp(tokenA),
    ]);

    try {
      // Partial overlap on T4 (18:00-20:00 vs 19:00-21:00) in parallel -> 1 wins, 1 loses
      const [r1, r2] = await Promise.all([
        c1.callTool({
          name: "create_booking",
          arguments: {
            table_id: "T4",
            guest_name: "Parallel 18:00",
            party_size: 4,
            starts_at: "2026-09-20T18:00:00",
          },
        }),
        c2.callTool({
          name: "create_booking",
          arguments: {
            table_id: "T4",
            guest_name: "Parallel 19:00",
            party_size: 4,
            starts_at: "2026-09-20T19:00:00",
          },
        }),
      ]);

      expect([!r1.isError, !r2.isError].filter(Boolean)).toHaveLength(1);
      const failed = r1.isError ? r1 : r2;
      expect(parseToolJson<{ error: { code: string } }>(failed).error.code).toBe(
        "SLOT_UNAVAILABLE",
      );

      // Independent tables T1 and T2 at the exact same slot -> both succeed
      const [t1Res, t2Res] = await Promise.all([
        c3.callTool({
          name: "create_booking",
          arguments: {
            table_id: "T1",
            guest_name: "Parallel T1",
            party_size: 2,
            starts_at: "2026-09-21T19:00:00",
          },
        }),
        c4.callTool({
          name: "create_booking",
          arguments: {
            table_id: "T2",
            guest_name: "Parallel T2",
            party_size: 2,
            starts_at: "2026-09-21T19:00:00",
          },
        }),
      ]);

      expect(t1Res.isError).toBeFalsy();
      expect(t2Res.isError).toBeFalsy();
    } finally {
      await Promise.all([c1.close(), c2.close(), c3.close(), c4.close()]);
    }
  });

  it("enforces GiST exclusion constraint at DB level and rejects duplicate table IDs on onboarding", async () => {
    const dupRes = await fetch(`${baseUrl}/admin/restaurants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Admin-Key": adminKey,
      },
      body: JSON.stringify({
        slug: `dup_${runId}`,
        name: "Duplicate Tables Resto",
        tables: [
          { id: "T1", label: "First", capacity: 2 },
          { id: " T1 ", label: "Duplicate", capacity: 4 },
        ],
      }),
    });
    expect(dupRes.status).toBe(400);

    if (btreeGistEnabled) {
      const conRes = await pool.query<{ conname: string }>(
        `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_namespace n ON c.connamespace = n.oid
         WHERE n.nspname = $1 AND c.contype = 'x'`,
        [`tenant_${slugA}`],
      );
      expect(conRes.rows.some((r) => r.conname === "no_overlapping_confirmed_bookings")).toBe(
        true,
      );
    }
  });
});
