/**
 * RFC 8785 (JSON Canonicalization Scheme): sorted keys, no whitespace, ECMAScript number text.
 * Audit hashes and seal signatures are computed over this form so that anyone can recompute them
 * from an exported log without sharing our key order or formatting.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      // Number to string is the ECMAScript algorithm RFC 8785 asks for, and renders -0 as "0".
      if (!Number.isFinite(value)) throw new TypeError("JSON cannot represent NaN or Infinity");
      return String(value);
    case "string":
      // JSON.stringify escapes exactly as RFC 8785 requires (short escapes, lowercase \u00xx).
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(`Cannot canonicalize a value of type ${typeof value}`);
  }
  const obj = value as { toJSON?: () => unknown };
  if (typeof obj.toJSON === "function") return canonicalize(obj.toJSON());
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  // The default sort compares UTF-16 code units, which is the order the RFC specifies.
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`).join(",")}}`;
}
