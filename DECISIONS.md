# Decision Notes

## 1. Two decisions and the options I rejected

### Transaction-local `search_path` on a shared pool vs. per-tenant DB roles

I isolate each restaurant by opening a transaction in `withTenantTransaction` and running `SELECT set_config('search_path', $1, true)` with only `tenant_<slug>` (no `public`), using a single shared `pg.Pool`. Because `is_local` is `true`, PostgreSQL resets `search_path` when the transaction commits or rolls back, so pooled connections never leak one tenant's schema into another request.

I rejected creating a separate PostgreSQL `ROLE` and connection pool per restaurant. Many managed Postgres providers restrict `CREATEROLE` on standard users, and keeping one pool per tenant wastes connections when new restaurants are added at runtime without a restart.

### Table row lock (`FOR UPDATE`) plus GiST exclusion vs. `SERIALIZABLE` retries

In `create_booking`, the transaction locks the target row in `tables` (`SELECT ... FROM tables WHERE id = $1 FOR UPDATE`) before checking overlaps and inserting, backed by a database `EXCLUDE USING gist` constraint on `(table_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE (status = 'confirmed')`. Requests for the same table wait in order, while requests for other tables or restaurants run in parallel.

I rejected `SERIALIZABLE` isolation with application retry loops because serialization failures force retries even on unrelated traffic, and I rejected an application-only `SELECT` check because parallel requests race between `SELECT` and `INSERT`.

## 2. What I am least sure about

All tenant queries execute under one database user (`DATABASE_URL`), so isolation relies on every query running through `withTenantTransaction` with unqualified table names. A future bug that calls `pool.query(...)` directly outside `withTenantTransaction` or mixes in a raw schema name could cross schemas, whereas separate Postgres roles with `REVOKE ALL` would enforce isolation inside the database permission layer too.

I also run MCP over stateless HTTP (`sessionIdGenerator: undefined`) so no session state is shared in memory across tenants. That is safe for parallel tool calls, though clients that depend on persistent `GET /mcp` SSE streams cannot subscribe to server-pushed notifications.

## 3. Assumptions on the open details

- When a restaurant leaves, `POST /admin/restaurants/:slug/deactivate` revokes its token immediately (`status = 'deactivated'`, returning `401` on `/mcp`) and keeps its schema for 30 days (`purge_after`). `DELETE /admin/restaurants/:slug/purge` runs `DROP SCHEMA ... CASCADE` to delete the data (requiring deactivation first unless `?force=true`).
- Every booking lasts 2 hours using the half-open range `[starts_at, ends_at)`, so back-to-back bookings like `18:00` and `20:00` do not overlap.
- `cancel_booking` sets `status = 'cancelled'` instead of deleting the row so history stays intact while the partial GiST index frees the slot right away. `list_bookings(date)` hides cancelled bookings unless `include_cancelled: true` is passed.
- Each schema stores a `tables` table (`T1` through `T5` seeded by default), and `create_booking` checks that `table_id` exists and `party_size <= capacity`.
- Each restaurant has an IANA `timezone` (`America/New_York`, `Asia/Tokyo`, and so on). Timestamps are stored as UTC `TIMESTAMPTZ`; naive `starts_at` strings use the restaurant's timezone, `list_bookings(date)` filters by that local calendar date, and past dates are allowed so tests can use fixed dates.
- Tokens are stored as SHA-256 hashes in `public.tenants` and read live on every request (no cache) so onboarding and revocation work without restarting. `/admin/*` endpoints use `X-Admin-Key`.
