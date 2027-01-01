import { z } from "zod";

/** Stable, machine-readable error codes (api.md §8). */
export const ERROR_CODES = [
  "not_found",
  "forbidden",
  "unauthenticated",
  "invalid_input",
  "conflict",
  "rate_limited",
  "space_offline",
  "vm_restarting",
  "quota_exceeded",
  "unavailable_in_air_gap",
  /** A Director call waiting for its person to allow it, with `details.requestId` (director.md §4.1). */
  "confirmation_pending",
  "unavailable",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const HTTP_STATUS: Record<ErrorCode, number> = {
  not_found: 404,
  forbidden: 403,
  unauthenticated: 401,
  invalid_input: 400,
  conflict: 409,
  rate_limited: 429,
  space_offline: 503,
  vm_restarting: 503,
  quota_exceeded: 413,
  unavailable_in_air_gap: 503,
  confirmation_pending: 409,
  unavailable: 503,
  internal: 500,
};

export const apiErrorBody = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ApiErrorBody = z.infer<typeof apiErrorBody>;

/** The one error type every surface returns. `message` says what happened and what to do next. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toJSON(): ApiErrorBody {
    return this.details
      ? { code: this.code, message: this.message, details: this.details }
      : { code: this.code, message: this.message };
  }

  static from(err: unknown): ApiError {
    if (err instanceof ApiError) return err;
    return new ApiError(
      "internal",
      "Something went wrong on the server. Try again, and if it keeps happening, report a problem from the Health page.",
    );
  }
}
