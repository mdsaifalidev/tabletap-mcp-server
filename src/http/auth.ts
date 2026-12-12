import crypto from "node:crypto";
import type { Request } from "express";
import { AppError } from "../errors.js";

export function extractBearerToken(req: Request): string | undefined {
  const header = req.header("authorization");
  if (!header) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function assertAdminAuthorized(req: Request, expectedKey: string): void {
  const headerKey =
    req.header("x-admin-key")?.trim() ?? extractBearerToken(req);

  if (!headerKey) {
    throw new AppError("UNAUTHORIZED", "Missing admin credentials", 401);
  }
  if (!timingSafeEqualStrings(headerKey, expectedKey)) {
    throw new AppError("FORBIDDEN", "Invalid admin credentials", 403);
  }
}
