/**
 * The small YAML subset memory and skill files use: `key: value` lines between two `---` lines.
 * A parser of our own keeps the format a public contract that doesn't move with a library.
 */
export interface Parsed {
  data: Record<string, string | boolean>;
  body: string;
  /** False when the file has no frontmatter block at all. */
  hasFrontmatter: boolean;
}

export function parseFrontmatter(text: string): Parsed {
  const normal = text.replace(/\r\n/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normal);
  if (!match) return { data: {}, body: normal, hasFrontmatter: false };
  const data: Record<string, string | boolean> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    data[kv[1] as string] = scalar(kv[2] as string);
  }
  return { data, body: normal.slice(match[0].length), hasFrontmatter: true };
}

function scalar(raw: string): string | boolean {
  const value = raw.trim();
  const quoted = /^(["'])(.*)\1/.exec(value);
  if (quoted) {
    if (quoted[1] === "'") return (quoted[2] ?? "").replace(/''/g, "'");
    try {
      return JSON.parse(value) as string;
    } catch {
      return quoted[2] ?? "";
    }
  }
  // An unquoted value ends at a " #" comment, as in YAML.
  const bare = value.replace(/\s+#.*$/, "").trim();
  if (bare === "true") return true;
  if (bare === "false") return false;
  return bare;
}

export function serializeFrontmatter(data: Record<string, string | boolean>, body: string): string {
  const lines = Object.entries(data).map(
    ([k, v]) => `${k}: ${typeof v === "boolean" ? String(v) : quote(v)}`,
  );
  const text = body.startsWith("\n") ? body.slice(1) : body;
  return `---\n${lines.join("\n")}\n---\n${text}${text.endsWith("\n") || text === "" ? "" : "\n"}`;
}

function quote(value: string): string {
  return /^[\w./ ()-]*$/.test(value) &&
    !/^(true|false)$/.test(value) &&
    value === value.trim() &&
    value !== ""
    ? value
    : JSON.stringify(value);
}
