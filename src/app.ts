import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { Pool } from "pg";
import type { AppConfig } from "./config.js";
import { requireTenantContext } from "./db/tenantContext.js";
import { AppError } from "./errors.js";
import { createAdminRouter } from "./http/adminRoutes.js";
import { extractBearerToken } from "./http/auth.js";
import { createTenantMcpServer } from "./mcp/server.js";

export function createApp(deps: {
  pool: Pool;
  config: Pick<AppConfig, "ADMIN_API_KEY">;
  btreeGistEnabled: boolean;
}): Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", async (_req, res) => {
    try {
      await deps.pool.query("SELECT 1");
      res.json({
        status: "ok",
        database: "connected",
        btreeGistEnabled: deps.btreeGistEnabled,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Database error";
      res.status(503).json({ status: "error", database: message });
    }
  });

  app.use(
    "/admin",
    createAdminRouter({
      pool: deps.pool,
      adminApiKey: deps.config.ADMIN_API_KEY,
      btreeGistEnabled: deps.btreeGistEnabled,
    }),
  );

  app.post("/mcp", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = extractBearerToken(req);
      const tenant = await requireTenantContext(deps.pool, token);

      const server = createTenantMcpServer(deps.pool, tenant);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on("close", () => {
        void transport.close();
        void server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      next(err);
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless Streamable HTTP mode",
      },
      id: null,
    });
  };

  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof AppError) {
        res.status(err.statusCode).json({
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }

      console.error("[TableTap] Unhandled HTTP error:", err);
      res.status(500).json({
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
        },
      });
    },
  );

  return app;
}
