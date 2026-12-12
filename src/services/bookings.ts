import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AppError } from "../errors.js";
import { withTenantTransaction, type TenantContext } from "../db/tenantContext.js";

export const BOOKING_DURATION_HOURS = 2;

const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OFFSET_ISO_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;
const NAIVE_ISO_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?$/;

export type ParsedStartsAt =
  | { kind: "offset"; isoUtc: string }
  | { kind: "naive"; wallTimestamp: string };

export interface BookingRecord {
  id: string;
  tableId: string;
  tableLabel: string;
  tableCapacity: number;
  guestName: string;
  partySize: number;
  startsAt: string;
  endsAt: string;
  status: "confirmed" | "cancelled";
  createdAt: string;
  cancelledAt: string | null;
}

export function assertValidCalendarDate(dateStr: string): string {
  const match = DATE_REGEX.exec(dateStr.trim());
  if (!match) {
    throw new AppError(
      "VALIDATION_ERROR",
      "date must be formatted as YYYY-MM-DD",
      400,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid calendar date: ${dateStr}`,
      400,
    );
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function assertValidTimeParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  raw: string,
): void {
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Invalid starts_at date/time value: ${raw}`,
      400,
    );
  }
}

export function parseStartsAtInput(raw: string): ParsedStartsAt {
  const trimmed = raw.trim();
  const offsetMatch = OFFSET_ISO_REGEX.exec(trimmed);
  if (offsetMatch) {
    assertValidTimeParts(
      Number(offsetMatch[1]),
      Number(offsetMatch[2]),
      Number(offsetMatch[3]),
      Number(offsetMatch[4]),
      Number(offsetMatch[5]),
      Number(offsetMatch[6] ?? "0"),
      raw,
    );
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Invalid ISO-8601 starts_at value: ${raw}`,
        400,
      );
    }
    return { kind: "offset", isoUtc: parsed.toISOString() };
  }

  const naiveMatch = NAIVE_ISO_REGEX.exec(trimmed);
  if (naiveMatch) {
    assertValidTimeParts(
      Number(naiveMatch[1]),
      Number(naiveMatch[2]),
      Number(naiveMatch[3]),
      Number(naiveMatch[4]),
      Number(naiveMatch[5]),
      Number(naiveMatch[6] ?? "0"),
      raw,
    );
    const sec = naiveMatch[6] ?? "00";
    return {
      kind: "naive",
      wallTimestamp: `${naiveMatch[1]}-${naiveMatch[2]}-${naiveMatch[3]} ${naiveMatch[4]}:${naiveMatch[5]}:${sec}`,
    };
  }

  throw new AppError(
    "VALIDATION_ERROR",
    "starts_at must be an ISO-8601 datetime (e.g. 2026-06-15T19:00:00Z or 2026-06-15T19:00:00)",
    400,
  );
}

export function assertValidUuid(id: string, fieldName = "booking_id"): string {
  const trimmed = id.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new AppError(
      "VALIDATION_ERROR",
      `${fieldName} must be a valid UUID`,
      400,
    );
  }
  return trimmed;
}

interface BookingRow {
  id: string;
  table_id: string;
  table_label: string;
  table_capacity: number;
  guest_name: string;
  party_size: number;
  starts_at: Date;
  ends_at: Date;
  status: "confirmed" | "cancelled";
  created_at: Date;
  cancelled_at: Date | null;
}

function mapBookingRow(row: BookingRow): BookingRecord {
  return {
    id: row.id,
    tableId: row.table_id,
    tableLabel: row.table_label,
    tableCapacity: row.table_capacity,
    guestName: row.guest_name,
    partySize: row.party_size,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    status: row.status,
    createdAt: row.created_at.toISOString(),
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
  };
}

async function resolveWindowTimestamps(
  client: PoolClient,
  parsed: ParsedStartsAt,
  timezone: string,
): Promise<{ startsAt: Date; endsAt: Date }> {
  if (parsed.kind === "offset") {
    const startsAt = new Date(parsed.isoUtc);
    const endsAt = new Date(
      startsAt.getTime() + BOOKING_DURATION_HOURS * 60 * 60 * 1000,
    );
    return { startsAt, endsAt };
  }

  const res = await client.query<{ starts_at: Date; ends_at: Date }>(
    `SELECT
       ($1::timestamp AT TIME ZONE $2) AS starts_at,
       (($1::timestamp AT TIME ZONE $2) + ($3 * interval '1 hour')) AS ends_at`,
    [parsed.wallTimestamp, timezone, BOOKING_DURATION_HOURS],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError("VALIDATION_ERROR", "Unable to resolve starts_at timestamp", 400);
  }
  return { startsAt: row.starts_at, endsAt: row.ends_at };
}

export async function listBookings(
  pool: Pool,
  tenant: TenantContext,
  input: { date: string; includeCancelled?: boolean },
): Promise<{ date: string; timezone: string; bookings: BookingRecord[] }> {
  const date = assertValidCalendarDate(input.date);
  const includeCancelled = Boolean(input.includeCancelled);

  const bookings = await withTenantTransaction(pool, tenant, async (client) => {
    const res = await client.query<BookingRow>(
      `SELECT
         b.id,
         b.table_id,
         t.label AS table_label,
         t.capacity AS table_capacity,
         b.guest_name,
         b.party_size,
         b.starts_at,
         b.ends_at,
         b.status,
         b.created_at,
         b.cancelled_at
       FROM bookings b
       JOIN tables t ON t.id = b.table_id
       WHERE b.starts_at >= ($1::date::timestamp AT TIME ZONE $2)
         AND b.starts_at < (($1::date + 1)::timestamp AT TIME ZONE $2)
         AND ($3::boolean OR b.status = 'confirmed')
       ORDER BY b.starts_at ASC, b.created_at ASC`,
      [date, tenant.timezone, includeCancelled],
    );
    return res.rows.map(mapBookingRow);
  });

  return {
    date,
    timezone: tenant.timezone,
    bookings,
  };
}

export async function createBooking(
  pool: Pool,
  tenant: TenantContext,
  input: {
    tableId: string;
    guestName: string;
    partySize: number;
    startsAt: string;
  },
): Promise<BookingRecord> {
  const tableId = input.tableId.trim();
  const guestName = input.guestName.trim();
  const partySize = input.partySize;

  if (!tableId) {
    throw new AppError("VALIDATION_ERROR", "table_id is required", 400);
  }
  if (!guestName || guestName.length > 120) {
    throw new AppError(
      "VALIDATION_ERROR",
      "guest_name must be between 1 and 120 characters",
      400,
    );
  }
  if (!Number.isInteger(partySize) || partySize <= 0) {
    throw new AppError(
      "VALIDATION_ERROR",
      "party_size must be a positive integer",
      400,
    );
  }

  const parsedStartsAt = parseStartsAtInput(input.startsAt);

  return withTenantTransaction(pool, tenant, async (client) => {
    const { startsAt, endsAt } = await resolveWindowTimestamps(
      client,
      parsedStartsAt,
      tenant.timezone,
    );

    // Layer 1 concurrency guard: lock the target table row in this tenant's schema
    // so parallel booking requests for the same table serialize cleanly.
    const tableRes = await client.query<{
      id: string;
      label: string;
      capacity: number;
    }>(
      `SELECT id, label, capacity
       FROM tables
       WHERE id = $1
       FOR UPDATE`,
      [tableId],
    );

    const table = tableRes.rows[0];
    if (!table) {
      throw new AppError(
        "TABLE_NOT_FOUND",
        `Table '${tableId}' does not exist for restaurant '${tenant.slug}'`,
        404,
      );
    }

    if (partySize > table.capacity) {
      throw new AppError(
        "CAPACITY_EXCEEDED",
        `Party size ${partySize} exceeds capacity ${table.capacity} of table '${table.id}'`,
        400,
        { tableId: table.id, capacity: table.capacity, partySize },
      );
    }

    const overlapRes = await client.query<{
      id: string;
      starts_at: Date;
      ends_at: Date;
    }>(
      `SELECT id, starts_at, ends_at
       FROM bookings
       WHERE table_id = $1
         AND status = 'confirmed'
         AND tstzrange(starts_at, ends_at, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')
       LIMIT 1`,
      [table.id, startsAt.toISOString(), endsAt.toISOString()],
    );

    if (overlapRes.rows[0]) {
      throw new AppError(
        "SLOT_UNAVAILABLE",
        `Table '${table.id}' is already booked during ${startsAt.toISOString()} - ${endsAt.toISOString()}`,
        409,
        {
          tableId: table.id,
          conflictingBookingId: overlapRes.rows[0].id,
        },
      );
    }

    const bookingId = crypto.randomUUID();
    try {
      const insertRes = await client.query<{
        id: string;
        table_id: string;
        guest_name: string;
        party_size: number;
        starts_at: Date;
        ends_at: Date;
        status: "confirmed" | "cancelled";
        created_at: Date;
        cancelled_at: Date | null;
      }>(
        `INSERT INTO bookings (id, table_id, guest_name, party_size, starts_at, ends_at, status)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, 'confirmed')
         RETURNING id, table_id, guest_name, party_size, starts_at, ends_at, status, created_at, cancelled_at`,
        [
          bookingId,
          table.id,
          guestName,
          partySize,
          startsAt.toISOString(),
          endsAt.toISOString(),
        ],
      );

      const inserted = insertRes.rows[0];
      if (!inserted) {
        throw new Error("Insert booking did not return a row");
      }

      return mapBookingRow({
        ...inserted,
        table_label: table.label,
        table_capacity: table.capacity,
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      // Layer 2 concurrency guard: Postgres exclusion constraint violation (23P01)
      if (pgErr.code === "23P01") {
        throw new AppError(
          "SLOT_UNAVAILABLE",
          `Table '${table.id}' is already booked during ${startsAt.toISOString()} - ${endsAt.toISOString()}`,
          409,
        );
      }
      throw err;
    }
  });
}

export async function cancelBooking(
  pool: Pool,
  tenant: TenantContext,
  input: { bookingId: string },
): Promise<BookingRecord> {
  const bookingId = assertValidUuid(input.bookingId, "booking_id");

  return withTenantTransaction(pool, tenant, async (client) => {
    const updateRes = await client.query<BookingRow>(
      `WITH updated AS (
         UPDATE bookings
         SET status = 'cancelled', cancelled_at = NOW()
         WHERE id = $1 AND status = 'confirmed'
         RETURNING id, table_id, guest_name, party_size, starts_at, ends_at, status, created_at, cancelled_at
       )
       SELECT
         u.id,
         u.table_id,
         t.label AS table_label,
         t.capacity AS table_capacity,
         u.guest_name,
         u.party_size,
         u.starts_at,
         u.ends_at,
         u.status,
         u.created_at,
         u.cancelled_at
       FROM updated u
       JOIN tables t ON t.id = u.table_id`,
      [bookingId],
    );

    const updated = updateRes.rows[0];
    if (updated) {
      return mapBookingRow(updated);
    }

    const existingRes = await client.query<{ status: string }>(
      `SELECT status FROM bookings WHERE id = $1`,
      [bookingId],
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      throw new AppError(
        "BOOKING_NOT_FOUND",
        `Booking '${bookingId}' not found for restaurant '${tenant.slug}'`,
        404,
      );
    }

    throw new AppError(
      "ALREADY_CANCELLED",
      `Booking '${bookingId}' is already cancelled`,
      409,
    );
  });
}
