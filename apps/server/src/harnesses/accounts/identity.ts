/**
 * Who a kept sign-in belongs to, read from the harness's own login data (harnesses.md §6, "Account email"): an
 * `email` field in its file, or the `email` claim of an OpenID `id_token` in it (Codex's `auth.json`). Only the
 * address leaves here; nothing else of the credential is returned, kept or logged, and a token is never verified
 * or sent anywhere. Null when the data names no address (Claude Code's kept token is a bare token).
 */

const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
/** `id_token_email` is Antigravity's, beside its token. */
const EMAIL_KEYS = new Set([
  "email",
  "emailaddress",
  "email_address",
  "useremail",
  "user_email",
  "id_token_email",
]);
const ID_TOKEN_KEYS = new Set(["id_token", "idtoken"]);
/** How deep the file is searched: login files nest the account a level or two down. */
const MAX_DEPTH = 4;

/** An address worth showing, or null: trimmed, plausible, and short enough that it isn't something else. */
export function emailOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length <= 254 && EMAIL.test(text) ? text : null;
}

/** The `email` claim of a JWT's payload, read without verifying it (it only labels the account). */
function jwtEmail(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object"
      ? emailOf((payload as Record<string, unknown>).email)
      : null;
  } catch {
    return null;
  }
}

function search(value: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH || !value || typeof value !== "object") return null;
  if (Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  // A plain field first: it is what the harness itself says the account is.
  for (const [key, field] of Object.entries(record)) {
    if (EMAIL_KEYS.has(key.toLowerCase())) {
      const email = emailOf(field);
      if (email) return email;
    }
  }
  for (const [key, field] of Object.entries(record)) {
    if (ID_TOKEN_KEYS.has(key.toLowerCase()) && typeof field === "string") {
      const email = jwtEmail(field);
      if (email) return email;
    }
  }
  for (const field of Object.values(record)) {
    const email = search(field, depth + 1);
    if (email) return email;
  }
  return null;
}

/** The account's email in a kept sign-in file, or null when it names none or isn't JSON. */
export function credentialEmail(bytes: Uint8Array): string | null {
  if (bytes.length === 0 || bytes.length > 1_000_000) return null;
  try {
    return search(JSON.parse(Buffer.from(bytes).toString("utf8")), 0);
  } catch {
    return null;
  }
}
