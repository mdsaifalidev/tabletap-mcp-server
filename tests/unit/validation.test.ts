import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  assertValidSchemaName,
  assertValidSlug,
  assertValidTimezone,
  quoteIdent,
  slugToSchemaName,
} from "../../src/db/schema.js";
import { hashToken } from "../../src/db/tenantContext.js";
import { AppError } from "../../src/errors.js";
import {
  assertAdminAuthorized,
  extractBearerToken,
  timingSafeEqualStrings,
} from "../../src/http/auth.js";
import {
  assertValidCalendarDate,
  assertValidUuid,
  parseStartsAtInput,
} from "../../src/services/bookings.js";

describe("Schema & slug validation", () => {
  it("accepts valid lowercase slugs and builds tenant schema names", () => {
    expect(assertValidSlug("bistro_aurora")).toBe("bistro_aurora");
    expect(slugToSchemaName("cafe_luna_1")).toBe("tenant_cafe_luna_1");
    expect(assertValidSchemaName("tenant_sakura_table")).toBe("tenant_sakura_table");
  });

  it("rejects unsafe slugs and schema names", () => {
    expect(() => assertValidSlug("BistroAurora")).toThrow(AppError);
    expect(() => assertValidSlug("bad-slug")).toThrow(AppError);
    expect(() => assertValidSlug("a; DROP SCHEMA public;")).toThrow(AppError);
    expect(() => assertValidSchemaName("public")).toThrow(AppError);
    expect(() => assertValidSchemaName("tenant_bad-name")).toThrow(AppError);
  });

  it("quotes SQL identifiers safely", () => {
    expect(quoteIdent("tenant_bistro_aurora")).toBe('"tenant_bistro_aurora"');
    expect(quoteIdent('weird"name')).toBe('"weird""name"');
  });

  it("validates IANA timezones", () => {
    expect(assertValidTimezone("America/New_York")).toBe("America/New_York");
    expect(assertValidTimezone("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(() => assertValidTimezone("Mars/Olympus_Mons")).toThrow(AppError);
  });
});

describe("Booking input validation", () => {
  it("validates real calendar dates", () => {
    expect(assertValidCalendarDate("2026-06-15")).toBe("2026-06-15");
    expect(assertValidCalendarDate("2024-02-29")).toBe("2024-02-29");
    expect(() => assertValidCalendarDate("2026-02-30")).toThrow(AppError);
    expect(() => assertValidCalendarDate("2026-13-01")).toThrow(AppError);
    expect(() => assertValidCalendarDate("06/15/2026")).toThrow(AppError);
  });

  it("parses offset-aware and naive ISO-8601 starts_at timestamps", () => {
    expect(parseStartsAtInput("2026-06-15T19:00:00Z")).toEqual({
      kind: "offset",
      isoUtc: "2026-06-15T19:00:00.000Z",
    });

    expect(parseStartsAtInput("2026-06-15T19:00:00+09:00")).toEqual({
      kind: "offset",
      isoUtc: "2026-06-15T10:00:00.000Z",
    });

    expect(parseStartsAtInput("2026-06-15T19:00")).toEqual({
      kind: "naive",
      wallTimestamp: "2026-06-15 19:00:00",
    });
  });

  it("rejects malformed or out-of-range starts_at values", () => {
    expect(() => parseStartsAtInput("2026-02-30T19:00:00Z")).toThrow(AppError);
    expect(() => parseStartsAtInput("2026-06-15T25:00:00Z")).toThrow(AppError);
    expect(() => parseStartsAtInput("next friday at 7pm")).toThrow(AppError);
  });

  it("validates UUIDs", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    expect(assertValidUuid(id)).toBe(id);
    expect(() => assertValidUuid("not-a-uuid")).toThrow(AppError);
  });
});

describe("Auth & config helpers", () => {
  it("hashes tokens deterministically using SHA-256", () => {
    const h1 = hashToken("tt_bistro_aurora_dev_token");
    const h2 = hashToken("tt_bistro_aurora_dev_token");
    const h3 = hashToken("tt_sakura_table_dev_token");
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("performs constant-time string comparisons", () => {
    expect(timingSafeEqualStrings("secret-key", "secret-key")).toBe(true);
    expect(timingSafeEqualStrings("secret-key", "secret-kez")).toBe(false);
    expect(timingSafeEqualStrings("short", "longer-key")).toBe(false);
  });

  it("extracts Bearer tokens and validates admin credentials", () => {
    const mockReq = (headers: Record<string, string>) =>
      ({
        header: (name: string) => headers[name.toLowerCase()],
      }) as unknown as Request;

    expect(
      extractBearerToken(mockReq({ authorization: "Bearer my-token-123" })),
    ).toBe("my-token-123");
    expect(extractBearerToken(mockReq({ authorization: "Basic abc" }))).toBeUndefined();

    expect(() =>
      assertAdminAuthorized(mockReq({ "x-admin-key": "super-secret-key" }), "super-secret-key"),
    ).not.toThrow();

    expect(() =>
      assertAdminAuthorized(mockReq({}), "super-secret-key"),
    ).toThrow(AppError);

    expect(() =>
      assertAdminAuthorized(mockReq({ "x-admin-key": "wrong-key-value" }), "super-secret-key"),
    ).toThrow(AppError);
  });

  it("validates environment config", () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/tabletap",
      DATABASE_SSL: "false",
      PORT: "4000",
      ADMIN_API_KEY: "admin-secret-123",
    });

    expect(cfg.PORT).toBe(4000);
    expect(cfg.DATABASE_SSL).toBe(false);
    expect(cfg.SEED_BISTRO_AURORA_TOKEN).toBe("tt_bistro_aurora_dev_token");

    expect(() =>
      loadConfig({
        DATABASE_URL: "",
        ADMIN_API_KEY: "short",
      }),
    ).toThrow();
  });
});
