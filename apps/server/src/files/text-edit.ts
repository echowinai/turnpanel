import { ApiError } from "@turnpanel/api";

export interface TextEdit {
  old?: string | undefined;
  new?: string | undefined;
  all?: boolean | undefined;
  patch?: string | undefined;
}

const CONTEXT_CHARS = 240;

function around(text: string, needle: string): string {
  // Show where the caller probably meant: the first line of what they sent, if it appears at all.
  const firstLine = needle.split("\n").find((l) => l.trim() !== "") ?? needle;
  const at = text.indexOf(firstLine.trim());
  if (at < 0) return text.slice(0, CONTEXT_CHARS);
  return text.slice(Math.max(0, at - 60), at + CONTEXT_CHARS);
}

/** One exact-match replacement. Matching exact text is the conflict check (memory-and-skills.md §4). */
export function replaceExact(
  text: string,
  edit: { old: string; new: string; all?: boolean | undefined },
): string {
  if (edit.old === "") throw new ApiError("invalid_input", "`old` is empty. Give the exact text to replace.");
  const count = text.split(edit.old).length - 1;
  if (count === 0) {
    throw new ApiError(
      "conflict",
      `The text to replace wasn't found, so nothing changed. The file may have changed since you read it. Nearby text:\n${around(text, edit.old)}`,
    );
  }
  if (count > 1 && !edit.all) {
    throw new ApiError(
      "conflict",
      `The text to replace appears ${count} times. Add more surrounding text to make it unique, or set all to true.`,
    );
  }
  return edit.all ? text.split(edit.old).join(edit.new) : text.replace(edit.old, () => edit.new);
}

/**
 * Applies a unified diff to one file. Hunks are located by their text, not their line numbers,
 * so a patch written against slightly older content still applies when the touched text is unchanged.
 */
export function applyUnifiedDiff(text: string, patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const hunks: { from: string[]; to: string[] }[] = [];
  let current: { from: string[]; to: string[] } | undefined;
  for (const line of lines) {
    if (line.startsWith("@@")) {
      current = { from: [], to: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue; // headers such as --- and +++ before the first hunk
    if (line.startsWith("\\")) continue;
    const tag = line[0];
    const rest = line.slice(1);
    if (tag === " ") {
      current.from.push(rest);
      current.to.push(rest);
    } else if (tag === "-") current.from.push(rest);
    else if (tag === "+") current.to.push(rest);
    else if (line === "") {
      // An empty context line that lost its leading space.
      current.from.push("");
      current.to.push("");
    }
  }
  if (hunks.length === 0) {
    throw new ApiError("invalid_input", "The patch has no hunks. Send a unified diff with @@ lines.");
  }
  let out = text.replace(/\r\n/g, "\n").split("\n");
  let from = 0;
  for (const [i, hunk] of hunks.entries()) {
    // Trailing empty lines come from the diff's own final newline, not from the file.
    while (
      hunk.from.length > 0 &&
      hunk.from[hunk.from.length - 1] === "" &&
      hunk.to[hunk.to.length - 1] === ""
    ) {
      hunk.from.pop();
      hunk.to.pop();
    }
    const at = findBlock(out, hunk.from, from);
    if (at < 0) {
      throw new ApiError(
        "conflict",
        `Hunk ${i + 1} of the patch doesn't match the file, so nothing changed. The file may have changed since you read it. Nearby text:\n${around(out.join("\n"), hunk.from.join("\n"))}`,
      );
    }
    out = [...out.slice(0, at), ...hunk.to, ...out.slice(at + hunk.from.length)];
    from = at + hunk.to.length;
  }
  return out.join("\n");
}

function findBlock(lines: string[], block: string[], start: number): number {
  if (block.length === 0) return lines.length;
  for (let i = start; i + block.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < block.length; j++) {
      if (lines[i + j] !== block[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/** Applies whichever of replace or patch the caller sent. */
export function applyEdit(text: string, edit: TextEdit): string {
  if (edit.patch !== undefined) return applyUnifiedDiff(text, edit.patch);
  if (edit.old !== undefined) {
    return replaceExact(text, { old: edit.old, new: edit.new ?? "", all: edit.all });
  }
  throw new ApiError("invalid_input", "Send `old` and `new`, a `patch`, or the whole content.");
}
