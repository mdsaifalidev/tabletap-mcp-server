# TableTap

Schema-per-tenant MCP server for restaurant table bookings built with TypeScript, Express, and PostgreSQL.

## How to run it

1. Install dependencies and create `.env` from the template:
   ```bash
   npm install
   cp .env.example .env
   ```
   Set `DATABASE_URL` (PostgreSQL connection string) and `ADMIN_API_KEY` in `.env`. Keep `DATABASE_SSL=true` for cloud databases (`DATABASE_SSL_REJECT_UNAUTHORIZED=false` works with Aiven/Supabase chains).
2. Start the server (auto-creates `public.tenants` and seeds two restaurants):
   ```bash
   npm run dev
   ```
   Seeded tokens: `tt_bistro_aurora_dev_token` (`America/New_York`) and `tt_sakura_table_dev_token` (`Asia/Tokyo`).
3. Run tests and the end-to-end demo:
   ```bash
   npm run build
   npm test
   npm run demo
   ```
4. Connect with MCP Inspector (`npx @modelcontextprotocol/inspector`) or any MCP client (`mcpServers` config) using Streamable HTTP at `http://localhost:3000/mcp` with header `Authorization: Bearer tt_bistro_aurora_dev_token`.

## How tenants are stored

`public.tenants` holds the shared control-plane registry (`id`, `slug`, `name`, `schema_name`, `token_hash`, `timezone`, `status`, `deactivated_at`, `purge_after`). No guest or booking data lives in `public`.

Each restaurant gets its own PostgreSQL schema (`tenant_<slug>`, such as `tenant_bistro_aurora` and `tenant_sakura_table`) with two tables:

- `tables` (`id`, `label`, `capacity`)
- `bookings` (`id`, `table_id`, `guest_name`, `party_size`, `starts_at`, `ends_at`, `status`, `cancelled_at`) plus a GiST exclusion constraint preventing overlapping confirmed bookings on the same table

## How the server picks the schema for each request

1. Every `POST /mcp` request sends `Authorization: Bearer <token>`.
2. `requireTenantContext` hashes the token with SHA-256 and queries `public.tenants` for a matching `token_hash` with `status = 'active'` (no in-memory cache, so new or deactivated restaurants apply right away).
3. `withTenantTransaction` opens a transaction (`BEGIN`), validates `schema_name` against `^tenant_[a-z0-9][a-z0-9_]{1,40}$`, and runs `SELECT set_config('search_path', $1, true)` with only that tenant schema (excluding `public`).
4. `is_local = true` resets `search_path` automatically on `COMMIT` or `ROLLBACK` before the connection returns to `pg.Pool`.

## Tools and admin endpoints

- MCP tools on `POST /mcp`: `list_bookings(date, include_cancelled?)`, `create_booking(table_id, guest_name, party_size, starts_at)`, `cancel_booking(booking_id)`.
- Admin endpoints (`X-Admin-Key` header): `GET /admin/restaurants`, `POST /admin/restaurants` (zero-restart onboarding), `POST /admin/restaurants/:slug/deactivate`, `DELETE /admin/restaurants/:slug/purge`.
- Architecture diagram: [docs/architecture.svg](./docs/architecture.svg)
