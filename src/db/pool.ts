import { Pool } from "pg";
import type { AppConfig } from "../config.js";

function normalizeConnectionString(
  rawUrl: string,
  sslEnabled: boolean,
  rejectUnauthorized: boolean,
): string {
  if (!sslEnabled || !rejectUnauthorized) {
    try {
      const parsed = new URL(rawUrl);
      parsed.searchParams.delete("sslmode");
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }
  return rawUrl;
}

export function createPool(
  config: Pick<
    AppConfig,
    "DATABASE_URL" | "DATABASE_SSL" | "DATABASE_SSL_REJECT_UNAUTHORIZED"
  > & { DATABASE_POOL_MAX?: number },
): Pool {
  const connectionString = normalizeConnectionString(
    config.DATABASE_URL,
    config.DATABASE_SSL,
    config.DATABASE_SSL_REJECT_UNAUTHORIZED,
  );

  return new Pool({
    connectionString,
    ssl: config.DATABASE_SSL
      ? { rejectUnauthorized: config.DATABASE_SSL_REJECT_UNAUTHORIZED }
      : false,
    max: config.DATABASE_POOL_MAX ?? 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });
}
