export type ErrorCode =
  | "unauthenticated" | "forbidden" | "not_found" | "invalid_input" | "conflict"
  | "rate_limited" | "quota_exceeded" | "mfa_required" | "action_required" | "unavailable" | "internal";

const STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401, forbidden: 403, not_found: 404, invalid_input: 400, conflict: 409,
  rate_limited: 429, quota_exceeded: 413, mfa_required: 401, action_required: 403, unavailable: 503, internal: 500,
};

/** Domain error with a safe, user-facing message. Anything else is reported as "internal". */
export class AppError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly details?: unknown) {
    super(message);
    this.name = "AppError";
  }
  get status(): number {
    return STATUS[this.code];
  }
}

export const notFound = (what = "Resource") => new AppError("not_found", `${what} not found`);
export const forbidden = (msg = "You do not have access to this resource") => new AppError("forbidden", msg);
export const invalid = (msg: string, details?: unknown) => new AppError("invalid_input", msg, details);
