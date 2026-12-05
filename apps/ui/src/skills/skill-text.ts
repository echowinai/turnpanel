/** What a new skill starts with: front matter the server checks against the folder name. */
export const newSkillText = (name: string) =>
  `---\nname: ${name}\ndescription: Say in one line when to use this skill\n---\n\nWrite the steps here.\n`;

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function splitSkillText(text: string) {
  const match = FRONTMATTER.exec(text);
  return { header: match?.[0] ?? "", body: match ? text.slice(match[0].length) : text };
}

export const stripFrontmatter = (text: string) => splitSkillText(text).body;

function unquote(value: string): string {
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

/** Keep comments and other YAML fields when a particular form field changes. */
export function frontmatterFields(text: string): Record<string, string> {
  const match = FRONTMATTER.exec(text);
  return Object.fromEntries(
    [...(match?.[1] ?? "").matchAll(/^([A-Za-z][\w-]*):[ \t]*(.*)((?:\r?\n[ \t]+[^\r\n]*)*)/gm)].map(
      ([, key, value, block]) => [key, unquote(`${value ?? ""}${block ?? ""}`)],
    ),
  );
}

export function updateFrontmatter(text: string, key: string, value: string) {
  const match = FRONTMATTER.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  const lines = match?.[1] ?? "";
  const field = new RegExp(`^${key}:[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*`, "m");
  const clean = value.replace(/[\r\n]+/g, " ");
  const scalar = key === "name" || key === "description";
  const replacement = `${key}: ${scalar && /[:#"'[\]{}]|^(?:true|false)$/.test(clean) ? JSON.stringify(clean) : clean}`;
  const next = field.test(lines)
    ? lines.replace(field, () => replacement)
    : [lines, replacement].filter(Boolean).join("\n");
  return `---\n${next}\n---\n${body}`;
}

export function skillProblems(skill: string, text: string): string[] {
  if (!FRONTMATTER.test(text))
    return ["SKILL.md must start with front matter between two --- lines, with a name and a description."];
  const fields = frontmatterFields(text);
  const out: string[] = [];
  if (!fields.name?.trim()) out.push("Add a name to the front matter.");
  else if (fields.name.trim() !== skill)
    out.push(`The name (${fields.name}) must match the skill's folder (${skill}).`);
  if (!fields.description?.trim()) out.push("Add a one-line description to the front matter.");
  else if (fields.description.length > 1024) out.push("The description can have at most 1,024 characters.");
  return out;
}

/** Relative links to bundled references can be checked without opening an external address. */
export function skillWarnings(text: string, files: readonly string[]): string[] {
  const { description } = frontmatterFields(text);
  const warnings: string[] = [];
  if (description && !/\b(use|when|whenever|helps|for)\b/i.test(description))
    warnings.push("Describe when the harness should use this skill.");
  const body = stripFrontmatter(text).replace(/^(`{3,}|~{3,}).*\n[\s\S]*?^\1.*$/gm, "");
  const links = [...body.matchAll(/(?:\]\(|^\s*\[[^\]]+\]:\s*)<?((?:\.\/)?references\/[^\s)>]+)/gm)];
  for (const [, href] of links) {
    if (!href) continue;
    let path = href.replace(/^\.\//, "").split(/[?#]/)[0] ?? "";
    try {
      path = decodeURIComponent(path);
    } catch {
      // An invalid encoded path cannot match a file.
    }
    if (!files.includes(path)) warnings.push(`Reference not found: ${path}`);
  }
  return [...new Set(warnings)];
}

/** Who made a revision, from the JSON the server keeps: `{ person?, job?, via? }`. */
export function authorText(author: string): string {
  try {
    const a = JSON.parse(author) as { person?: string; job?: string; via?: string };
    if (a.via === "curator") return "background maintenance";
    if (a.via === "watcher") return "a file edit";
    if (a.job) return "a job";
    if (a.via === "key") return "an API key";
    if (a.person) return "a person";
  } catch {
    // Older records hold plain text.
    if (author) return author;
  }
  return "someone";
}
