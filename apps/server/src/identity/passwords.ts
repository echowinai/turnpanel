import { readFileSync } from "node:fs";
import { ApiError } from "@turnpanel/api";

export { MIN_PASSWORD_LENGTH } from "@turnpanel/api";

import { MIN_PASSWORD_LENGTH } from "@turnpanel/api";
/** Long enough for any passphrase, short enough that hashing one can't be used to burn CPU. */
export const MAX_PASSWORD_LENGTH = 256;

let common: ReadonlySet<string> | undefined;

/** The bundled list of common passwords (identity.md §3), read once and kept lower-case. */
function commonPasswords(): ReadonlySet<string> {
  if (!common) {
    const text = readFileSync(new URL("./common-passwords.txt", import.meta.url), "utf8");
    common = new Set(
      text
        .split("\n")
        .map((line) => line.trim().toLowerCase())
        .filter(Boolean),
    );
  }
  return common;
}

/**
 * Why a password is refused, or undefined when it is fine. A common word with digits or marks
 * tacked on ("Password!2024xyz") is as guessable as the word, so the trailing run is stripped before
 * the second look-up.
 */
export function passwordProblem(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `The password is too short. Use at least ${MIN_PASSWORD_LENGTH} characters; a few unrelated words make a good one.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `The password is too long. Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  const lower = password.toLowerCase();
  const stem = lower.replace(/[\d!@#$%^&*()_+=.,?-]+$/, "");
  const list = commonPasswords();
  if (list.has(lower) || (stem.length >= 4 && list.has(stem))) {
    return "That password is on the list of commonly used passwords. Choose something less guessable, such as a few unrelated words.";
  }
  if (new Set(lower).size <= 2) {
    return "That password repeats too few characters. Choose something less guessable.";
  }
  return undefined;
}

export function assertPasswordAllowed(password: string): void {
  const problem = passwordProblem(password);
  if (problem) throw new ApiError("invalid_input", problem);
}
