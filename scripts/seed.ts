import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { ensureControlPlane } from "../src/db/schema.js";
import { listRestaurants, seedDefaultRestaurants } from "../src/services/tenants.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config);

  try {
    const { btreeGistEnabled } = await ensureControlPlane(pool);
    await seedDefaultRestaurants(pool, config, btreeGistEnabled);
    const restaurants = await listRestaurants(pool);

    console.log("Seeded restaurants:");
    for (const r of restaurants) {
      console.log(`- ${r.slug} (${r.name}) -> schema=${r.schemaName}, tz=${r.timezone}, status=${r.status}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
