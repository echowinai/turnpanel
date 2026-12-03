// Values shorter than this are ignored: a 3 character value would match inside
// ordinary words and corrupt text far more often than it protects anything.
const MIN_SECRET_LENGTH = 6;

export interface Redaction<T> {
  value: T;
  /** Names of the secrets that were found, each once. */
  redacted: string[];
}

export interface Redactor {
  redact<T>(value: T): Redaction<T>;
  redactText(text: string): { text: string; redacted: string[] };
  createStreamRedactor(): StreamRedactor;
}

export interface StreamRedactor {
  /** Returns the text that is safe to release so far. */
  push(chunk: string): { text: string; redacted: string[] };
  /** Releases whatever is held back. Call once when the stream ends. */
  end(): { text: string; redacted: string[] };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function encodings(value: string): string[] {
  const buf = Buffer.from(value, "utf8");
  const b64 = buf.toString("base64");
  const b64url = buf.toString("base64url");
  const out = new Set<string>([
    value,
    b64,
    b64.replace(/=+$/, ""),
    b64url,
    encodeURIComponent(value),
    buf.toString("hex"),
    buf.toString("hex").toUpperCase(),
  ]);
  return [...out];
}

export function createRedactor(secrets: { name: string; value: string }[]): Redactor {
  const nameOf = new Map<string, string>();
  for (const secret of secrets) {
    if (secret.value.length < MIN_SECRET_LENGTH) continue;
    for (const form of encodings(secret.value)) {
      // The first secret listed wins when two share a form.
      if (!nameOf.has(form)) nameOf.set(form, secret.name);
    }
  }
  // Longest first, so a secret that contains another is replaced as a whole.
  const forms = [...nameOf.keys()].sort((a, b) => b.length - a.length);
  const matcher = forms.length > 0 ? new RegExp(forms.map(escapeRegExp).join("|"), "g") : undefined;
  const holdBack = forms.length > 0 ? (forms[0]?.length ?? 1) - 1 : 0;

  const replaceText = (text: string, found: Set<string>): string => {
    if (!matcher) return text;
    return text.replace(matcher, (hit) => {
      const name = nameOf.get(hit) ?? "";
      found.add(name);
      return `‹secret:${name}›`;
    });
  };

  const walk = (value: unknown, found: Set<string>): unknown => {
    if (typeof value === "string") return replaceText(value, found);
    if (Array.isArray(value)) return value.map((item) => walk(item, found));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[replaceText(key, found)] = walk(item, found);
      return out;
    }
    return value;
  };

  const redactor: Redactor = {
    redact<T>(value: T): Redaction<T> {
      const found = new Set<string>();
      return { value: walk(value, found) as T, redacted: [...found] };
    },
    redactText(text) {
      const found = new Set<string>();
      return { text: replaceText(text, found), redacted: [...found] };
    },
    createStreamRedactor() {
      let buffer = "";
      const release = (final: boolean) => {
        const found = new Set<string>();
        // A match that starts before `cut` has all of its characters in the
        // buffer, so it is final. Later starts might still grow into a longer
        // pattern when the next chunk arrives, so they stay held.
        const cut = final ? buffer.length : Math.max(0, buffer.length - holdBack);
        let out = "";
        let cursor = 0;
        if (matcher) {
          matcher.lastIndex = 0;
          for (let m = matcher.exec(buffer); m !== null && m.index < cut; m = matcher.exec(buffer)) {
            out += buffer.slice(cursor, m.index);
            const name = nameOf.get(m[0]) ?? "";
            found.add(name);
            out += `‹secret:${name}›`;
            cursor = m.index + m[0].length;
          }
        }
        const upTo = Math.max(cursor, cut);
        out += buffer.slice(cursor, upTo);
        buffer = buffer.slice(upTo);
        return { text: out, redacted: [...found] };
      };
      return {
        push(chunk) {
          buffer += chunk;
          return release(false);
        },
        end() {
          return release(true);
        },
      };
    },
  };
  return redactor;
}

/** A stream redactor built straight from a list of secrets. */
export function createStreamRedactor(secrets: { name: string; value: string }[]): StreamRedactor {
  return createRedactor(secrets).createStreamRedactor();
}
