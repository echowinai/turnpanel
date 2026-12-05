import { posix } from "node:path";
import type { SkillStore } from "../skills/skill-store.js";

type SkillEdit = { name: string; old: string; new: string };

/** A trusted correction can only replace one full prose line outside frontmatter and code blocks. */
function isProseReplacement(edit: SkillEdit, before: string): boolean {
  const prose = /^[\p{L}\p{N}][\p{L}\p{N} ,.'’()!?-]{0,239}$/u;
  if (!prose.test(edit.old) || !prose.test(edit.new) || before.split(edit.old).length !== 2) return false;
  let fenced = false;
  let frontmatter = false;
  for (const [index, line] of before.split(/\r?\n/).entries()) {
    if (line === "---" && (index === 0 || frontmatter)) {
      frontmatter = !frontmatter;
      continue;
    }
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    if (!frontmatter && !fenced && line === edit.old) return true;
  }
  return false;
}

/** The worker can apply an explicit human instruction without asking a model to repeat it. */
export function applySkillCorrections(store: SkillStore, evidence: string): string[] {
  const published: string[] = [];
  for (const line of evidence.split("\n")) {
    const match =
      /^Job (\S+), event (\d+): User correction: Correction: In skill `([a-z0-9][a-z0-9-]*)`, replace `([^`]+)` with `([^`]+)`\.$/.exec(
        line,
      );
    if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) continue;
    const { 1: job, 2: seq, 3: name, 4: old, 5: replacement } = match;
    try {
      const skill = store.use(name);
      if (
        skill.readOnly ||
        !skill.selfEvolving ||
        skill.selfEvolvingLocked ||
        !isProseReplacement({ name, old, new: replacement }, skill.instructions)
      )
        continue;
      const revision = store.edit(
        { skill: name, path: "SKILL.md", expectedContent: skill.instructions, old, new: replacement },
        { job, via: "curator", source: `Explicit user correction in job ${job}, event ${seq}` },
        { direct: true },
      );
      published.push(revision.id);
    } catch {
      // Missing skills and conflicts are left for the learning worker to investigate.
    }
  }
  return published;
}

/** Local Markdown link repairs can be proved from the published bundle without a model or shell. */
export function repairSkillLinks(store: SkillStore): string[] {
  const applied: string[] = [];
  for (const skill of store.list()) {
    if (skill.readOnly || !skill.selfEvolving || skill.selfEvolvingLocked) continue;
    const { instructions, files } = store.use(skill.name);
    const targets = files.filter((file) => /^references\/[\w./-]+\.md$/.test(file));
    let fenced = false;
    const lines = instructions.split(/(?<=\n)/);
    const content = lines
      .map((line) => {
        if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
        if (fenced || line.startsWith("    ")) return line;
        return line.replace(/(?<!!)\]\((references\/[\w./-]+\.md)\)/g, (match, old: string) => {
          if (old.split("/").includes("..") || files.includes(old)) return match;
          const matches = targets.filter((path) => posix.basename(path) === posix.basename(old));
          return matches.length === 1 ? `](${matches[0]})` : match;
        });
      })
      .join("");
    if (content === instructions) continue;
    try {
      const revision = store.edit(
        { skill: skill.name, path: "SKILL.md", expectedContent: instructions, content },
        { via: "curator", source: "Verified unique local reference target" },
        { direct: true },
      );
      applied.push(revision.id);
    } catch {
      // An intervening edit or a failed validation leaves the current revision in place.
    }
  }
  return applied;
}
