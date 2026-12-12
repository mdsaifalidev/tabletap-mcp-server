import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { AppError } from "../errors.js";
import {
  createRestaurant,
  deactivateRestaurant,
  listRestaurants,
  purgeRestaurant,
} from "../services/tenants.js";
import { assertAdminAuthorized } from "./auth.js";

const createRestaurantBodySchema = z.object({
  slug: z.string().min(2).max(41),
  name: z.string().min(1).max(120),
  timezone: z.string().min(1).optional(),
  token: z.string().min(8).optional(),
  tables: z
    .array(
      z.object({
        id: z.string().min(1).max(32),
        label: z.string().min(1).max(80),
        capacity: z.number().int().positive(),
      }),
    )
    .min(1)
    .optional(),
});

export function createAdminRouter(deps: {
  pool: Pool;
  adminApiKey: string;
  btreeGistEnabled: boolean;
}): Router {
  const router = Router();

  router.use((req, _res, next) => {
    try {
      assertAdminAuthorized(req, deps.adminApiKey);
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get("/restaurants", async (_req, res, next) => {
    try {
      const restaurants = await listRestaurants(deps.pool);
      res.json({ restaurants });
    } catch (err) {
      next(err);
    }
  });

  router.post("/restaurants", async (req, res, next) => {
    try {
      const parsed = createRestaurantBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", "Invalid request body", 400, {
          issues: parsed.error.issues,
        });
      }

      const result = await createRestaurant(
        deps.pool,
        parsed.data,
        deps.btreeGistEnabled,
      );
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post("/restaurants/:slug/deactivate", async (req, res, next) => {
    try {
      const slug = req.params.slug ?? "";
      const tenant = await deactivateRestaurant(deps.pool, slug);
      res.json({ tenant });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/restaurants/:slug/purge", async (req, res, next) => {
    try {
      const slug = req.params.slug ?? "";
      const force = req.query.force === "true";
      const tenant = await purgeRestaurant(deps.pool, slug, force);
      res.json({ tenant });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
