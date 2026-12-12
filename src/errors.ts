export type ErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "TABLE_NOT_FOUND"
  | "CAPACITY_EXCEEDED"
  | "SLOT_UNAVAILABLE"
  | "BOOKING_NOT_FOUND"
  | "ALREADY_CANCELLED"
  | "CONFLICT"
  | "INVALID_STATE";

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}
