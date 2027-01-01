import { ApiError, type ApiErrorBody, type ErrorCode } from "@turnpanel/api";

/** Exit codes (cli.md §5). */
export const EXIT = {
  ok: 0,
  toolError: 1,
  usage: 2,
  notSignedIn: 3,
  unavailable: 4,
  rateLimited: 5,
} as const;

const EXIT_BY_CODE: Record<ErrorCode, number> = {
  not_found: EXIT.toolError,
  forbidden: EXIT.notSignedIn,
  unauthenticated: EXIT.notSignedIn,
  invalid_input: EXIT.toolError,
  conflict: EXIT.toolError,
  rate_limited: EXIT.rateLimited,
  space_offline: EXIT.unavailable,
  vm_restarting: EXIT.unavailable,
  quota_exceeded: EXIT.toolError,
  unavailable_in_air_gap: EXIT.unavailable,
  confirmation_pending: EXIT.toolError,
  unavailable: EXIT.unavailable,
  internal: EXIT.toolError,
};

export function exitCodeFor(code: ErrorCode): number {
  return EXIT_BY_CODE[code];
}

/** The command line was wrong: an unknown flag, a missing required field, a bad value. */
export class UsageError extends Error {
  override name = "UsageError";
}

export type { ApiErrorBody };
export { ApiError };
