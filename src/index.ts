import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { ensureControlPlane } from "./db/schema.js";
import { seedDefaultRestaurants } from "./services/tenants.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config);

  const { btreeGistEnabled } = await ensureControlPlane(pool);
  await seedDefaultRestaurants(pool, config, btreeGistEnabled);

  const app = createApp({ pool, config, btreeGistEnabled });
  const server = app.listen(config.PORT, () => {
    console.log(
      `[TableTap] MCP Server listening on http://localhost:${config.PORT} (btree_gist=${btreeGistEnabled})`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[TableTap] Received ${signal}, shutting down...`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[TableTap] Fatal startup error:", err);
  process.exit(1);
});
