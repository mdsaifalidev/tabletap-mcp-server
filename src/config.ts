import { z } from "zod";
import dotenv from "dotenv";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: z
    .string()
    .optional()
    .transform((val) => val !== "false"),
  DATABASE_SSL_REJECT_UNAUTHORIZED: z
    .string()
    .optional()
    .transform((val) => val === "true"),
  DATABASE_POOL_MAX: z
    .string()
    .optional()
    .default("8")
    .transform((val) => Number.parseInt(val, 10))
    .refine((val) => Number.isInteger(val) && val >= 2 && val <= 100, {
      message: "DATABASE_POOL_MAX must be an integer between 2 and 100",
    }),
  PORT: z
    .string()
    .optional()
    .default("3000")
    .transform((val) => Number.parseInt(val, 10))
    .refine((val) => Number.isInteger(val) && val > 0 && val <= 65535, {
      message: "PORT must be a valid TCP port (1-65535)",
    }),
  ADMIN_API_KEY: z.string().min(8, "ADMIN_API_KEY must be at least 8 characters"),
  SEED_BISTRO_AURORA_TOKEN: z
    .string()
    .min(8)
    .optional()
    .default("tt_bistro_aurora_dev_token"),
  SEED_SAKURA_TABLE_TOKEN: z
    .string()
    .min(8)
    .optional()
    .default("tt_sakura_table_dev_token"),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  dotenv.config();
  return envSchema.parse(env);
}
