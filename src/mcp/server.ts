import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Pool } from "pg";
import { z } from "zod";
import type { TenantContext } from "../db/tenantContext.js";
import { AppError } from "../errors.js";
import {
  cancelBooking,
  createBooking,
  listBookings,
} from "../services/bookings.js";

function toToolSuccess(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toToolError(err: unknown): CallToolResult {
  if (err instanceof AppError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: {
                code: err.code,
                message: err.message,
                ...(err.details ? { details: err.details } : {}),
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const message =
    err instanceof Error ? err.message : "Unexpected internal server error";
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            error: {
              code: "INTERNAL_ERROR",
              message,
            },
          },
          null,
          2,
        ),
      },
    ],
  };
}

/**
 * Creates a tenant-scoped MCP server instance. Every registered tool executes
 * strictly within the authenticated restaurant's schema via `withTenantTransaction`.
 */
export function createTenantMcpServer(
  pool: Pool,
  tenant: TenantContext,
): McpServer {
  const server = new McpServer({
    name: "tabletap-mcp-server",
    version: "1.0.0",
  });

  server.registerTool(
    "list_bookings",
    {
      title: "List Bookings",
      description:
        "List table bookings for the authenticated restaurant on a given calendar date (YYYY-MM-DD in the restaurant's timezone).",
      inputSchema: {
        date: z
          .string()
          .describe("Calendar date formatted as YYYY-MM-DD (e.g. 2026-06-15)."),
        include_cancelled: z
          .boolean()
          .optional()
          .describe(
            "Optional. When true, includes cancelled bookings alongside confirmed bookings. Defaults to false.",
          ),
      },
    },
    async ({ date, include_cancelled }) => {
      try {
        const result = await listBookings(pool, tenant, {
          date,
          includeCancelled: include_cancelled,
        });
        return toToolSuccess({
          restaurant: { slug: tenant.slug, name: tenant.name },
          ...result,
        });
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "create_booking",
    {
      title: "Create Booking",
      description:
        "Create a 2-hour table reservation for the authenticated restaurant. Prevents overlapping bookings even under parallel requests.",
      inputSchema: {
        table_id: z
          .string()
          .describe("Target table identifier for this restaurant (e.g. T1)."),
        guest_name: z.string().describe("Guest full name or party name."),
        party_size: z
          .number()
          .int()
          .positive()
          .describe("Number of guests in the party."),
        starts_at: z
          .string()
          .describe(
            "Booking start time in ISO-8601 format (e.g. 2026-06-15T19:00:00Z or 2026-06-15T19:00:00 in restaurant timezone). Lasts 2 hours.",
          ),
      },
    },
    async ({ table_id, guest_name, party_size, starts_at }) => {
      try {
        const booking = await createBooking(pool, tenant, {
          tableId: table_id,
          guestName: guest_name,
          partySize: party_size,
          startsAt: starts_at,
        });
        return toToolSuccess({
          restaurant: { slug: tenant.slug, name: tenant.name },
          booking,
        });
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "cancel_booking",
    {
      title: "Cancel Booking",
      description:
        "Cancel an existing confirmed booking by its UUID, freeing the table slot for future reservations.",
      inputSchema: {
        booking_id: z.string().describe("UUID of the booking to cancel."),
      },
    },
    async ({ booking_id }) => {
      try {
        const booking = await cancelBooking(pool, tenant, {
          bookingId: booking_id,
        });
        return toToolSuccess({
          restaurant: { slug: tenant.slug, name: tenant.name },
          booking,
        });
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  return server;
}
