import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import dotenv from "dotenv";

dotenv.config();

const BASE_URL = process.env.DEMO_BASE_URL ?? `http://localhost:${process.env.PORT ?? "3000"}`;
const ADMIN_API_KEY = process.env.ADMIN_API_KEY ?? "change-me-admin-secret-key";
const AURORA_TOKEN = process.env.SEED_BISTRO_AURORA_TOKEN ?? "tt_bistro_aurora_dev_token";
const SAKURA_TOKEN = process.env.SEED_SAKURA_TABLE_TOKEN ?? "tt_sakura_table_dev_token";

async function createMcpClient(token: string): Promise<Client> {
  const client = new Client({ name: "tabletap-demo-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolText(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = result.content as Array<{ type: string; text?: string }>;
  const firstText = content.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(firstText);
}

async function main(): Promise<void> {
  console.log(`\n=== TableTap Demo against ${BASE_URL} ===\n`);

  const healthRes = await fetch(`${BASE_URL}/health`);
  console.log("1. Health check:", healthRes.status, await healthRes.json());

  const aurora = await createMcpClient(AURORA_TOKEN);
  const sakura = await createMcpClient(SAKURA_TOKEN);

  const demoDate = "2026-08-15";
  const slotA = "2026-08-15T19:00:00";

  console.log("\n2. Aurora Bistro creates a booking on T1...");
  const auroraCreate = await aurora.callTool({
    name: "create_booking",
    arguments: {
      table_id: "T1",
      guest_name: "Alice Johnson",
      party_size: 2,
      starts_at: slotA,
    },
  });
  const auroraBooking = parseToolText(auroraCreate) as {
    booking: { id: string };
  };
  console.log("   Created:", auroraBooking);

  console.log("\n3. Tenant isolation check: Sakura Table lists bookings & tries cancelling Aurora's ID...");
  const sakuraList = await sakura.callTool({
    name: "list_bookings",
    arguments: { date: demoDate },
  });
  console.log("   Sakura bookings:", parseToolText(sakuraList));

  const crossCancel = await sakura.callTool({
    name: "cancel_booking",
    arguments: { booking_id: auroraBooking.booking.id },
  });
  console.log("   Sakura cross-tenant cancel attempt (expected error):", parseToolText(crossCancel));

  console.log("\n4. Parallel double-booking race test (10 concurrent requests on Aurora T3 @ 20:00)...");
  const parallelClients = await Promise.all(
    Array.from({ length: 10 }, () => createMcpClient(AURORA_TOKEN)),
  );
  const raceResults = await Promise.all(
    parallelClients.map((client, idx) =>
      client.callTool({
        name: "create_booking",
        arguments: {
          table_id: "T3",
          guest_name: `Race Guest ${idx + 1}`,
          party_size: 4,
          starts_at: "2026-08-15T20:00:00",
        },
      }),
    ),
  );
  await Promise.all(parallelClients.map((c) => c.close()));

  const winningRace = raceResults.find((r) => !r.isError);
  const raceWinnerId = winningRace
    ? (parseToolText(winningRace) as { booking: { id: string } }).booking.id
    : null;
  const successes = raceResults.filter((r) => !r.isError).length;
  const failures = raceResults.filter((r) => r.isError).length;
  console.log(`   Race outcome: ${successes} succeeded, ${failures} rejected`);

  console.log("\n5. Cancel Aurora T1 booking & re-book same slot...");
  const cancelled = await aurora.callTool({
    name: "cancel_booking",
    arguments: { booking_id: auroraBooking.booking.id },
  });
  console.log("   Cancelled:", parseToolText(cancelled));

  const rebooked = await aurora.callTool({
    name: "create_booking",
    arguments: {
      table_id: "T1",
      guest_name: "Bob Smith",
      party_size: 2,
      starts_at: slotA,
    },
  });
  const rebookedData = parseToolText(rebooked) as { booking: { id: string } };
  console.log("   Re-booked:", rebookedData);

  console.log("\n6. Dynamic restaurant onboarding WITHOUT server restart (cafe_luna)...");
  const slug = `cafe_luna_${Date.now().toString().slice(-5)}`;
  const onboardRes = await fetch(`${BASE_URL}/admin/restaurants`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Key": ADMIN_API_KEY,
    },
    body: JSON.stringify({
      slug,
      name: "Cafe Luna",
      timezone: "Europe/London",
    }),
  });
  const onboarded = (await onboardRes.json()) as {
    tenant: { schemaName: string };
    token: string;
  };
  console.log("   Onboarded:", onboarded.tenant.schemaName);

  const luna = await createMcpClient(onboarded.token);
  const lunaBook = await luna.callTool({
    name: "create_booking",
    arguments: {
      table_id: "T1",
      guest_name: "Clara Oswald",
      party_size: 2,
      starts_at: slotA,
    },
  });
  console.log("   Cafe Luna first booking (no restart!):", parseToolText(lunaBook));

  console.log("\n7. Offboarding (soft-deactivate + purge demo tenant)...");
  const deactivateRes = await fetch(`${BASE_URL}/admin/restaurants/${slug}/deactivate`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_API_KEY },
  });
  console.log("   Deactivated:", deactivateRes.status, await deactivateRes.json());

  const rejectedRes = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${onboarded.token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  console.log("   Deactivated token /mcp status (expected 401):", rejectedRes.status);

  const purgeRes = await fetch(`${BASE_URL}/admin/restaurants/${slug}/purge`, {
    method: "DELETE",
    headers: { "X-Admin-Key": ADMIN_API_KEY },
  });
  console.log("   Purged demo schema:", purgeRes.status, await purgeRes.json());

  // Clean up Aurora's demo bookings so `npm run demo` stays repeatable
  for (const id of [raceWinnerId, rebookedData.booking?.id]) {
    if (id) {
      await aurora.callTool({ name: "cancel_booking", arguments: { booking_id: id } });
    }
  }

  await aurora.close();
  await sakura.close();
  await luna.close();
  console.log("\n=== Demo completed cleanly ===\n");
}

main().catch((err) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
