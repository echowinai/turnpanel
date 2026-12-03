/**
 * A random UUID. `crypto.randomUUID` exists only on secure origins (https or localhost), so a phone
 * opening the server by its LAN address over http builds one from `crypto.getRandomValues`, which
 * works everywhere.
 */
export function randomId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  // Version 4 and the RFC 9562 variant, as randomUUID sets them.
  const h = [...b]
    .map((x, i) =>
      (i === 6 ? (x & 0x0f) | 0x40 : i === 8 ? (x & 0x3f) | 0x80 : x).toString(16).padStart(2, "0"),
    )
    .join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
