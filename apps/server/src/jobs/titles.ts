import type { BackgroundModel } from "../models/background.js";

/** A job title is chrome, not prose; keep it inside one row (jobs.md section 3, Titles). */
export const TITLE_MAX = 80;
/** Where the first-line fallback cuts. */
const FALLBACK_MAX = 60;

/** How a job's title came to be. Only `manual` is protected from the automatic sources. */
/** Where a job's title came from; `agent` is the job naming itself (`jobs.setTitle`). */
export type TitleSource = "first_line" | "harness" | "generated" | "agent" | "manual";

/** Trim, collapse whitespace and cap at 200 code points (the v1 contract for any title). */
export function normalizeTitle(raw: string): string {
  return Array.from(raw.trim().replace(/\s+/g, " ")).slice(0, 200).join("").trim();
}

/**
 * The title a job has before anything better exists: the first line of the message, whitespace collapsed,
 * cut at a sentence or word boundary near 60 characters.
 */
export function heuristicTitle(text: string): string {
  const line = normalizeTitle(text.trim().split(/\r?\n/, 1)[0] ?? "");
  if (!line) return "New job";
  const chars = Array.from(line);
  if (chars.length <= FALLBACK_MAX) return line;
  const head = chars.slice(0, FALLBACK_MAX).join("");
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  if (sentence >= 20) return head.slice(0, sentence + 1);
  const space = head.lastIndexOf(" ");
  const cut = space >= 20 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:-]+$/u, "")}…`;
}

function hasLeadingEmoji(title: string): boolean {
  const first =
    new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(title)[Symbol.iterator]().next().value
      ?.segment ?? "";
  return (
    /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(first) &&
    title.slice(first.length).startsWith(" ")
  );
}

/** Accepts exactly one short line: an emoji, a space, then the name. Anything else is rejected. */
export function parseGeneratedTitle(raw: string): string | null {
  const line = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/\/no_?think/gi, "")
    .trim()
    .split(/\r?\n/, 1)[0];
  const title = normalizeTitle(
    (line ?? "").replace(/^(?:title|job(?: title| name)?)\s*:\s*/i, "").replace(/^[`"'“”]+|[`"'“”]+$/gu, ""),
  );
  if (!title || Array.from(title).length > TITLE_MAX) return null;
  if (!hasLeadingEmoji(title)) return null;
  return title;
}

const PROMPT =
  "/no_think Name an AI agent's job from the request and the result below. Reply with exactly ONE line: one " +
  "relevant emoji, one space, then a concise, specific name for the task or outcome, 3 to 8 words, under 80 " +
  "characters. Name the work, not the conversation. No label, markdown, quotes or explanation.";

const TIMEOUT_MS = 15_000;

/** Asks the space's background model for a title; null when it fails, times out or rambles. */
export async function suggestTitle(
  model: BackgroundModel,
  input: { request: string; result: string },
): Promise<string | null> {
  const prompt = `${PROMPT}\n\nUser request:\n${input.request.slice(0, 1200)}${
    input.result.trim() ? `\n\nResult:\n${input.result.trim().slice(0, 800)}` : ""
  }`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      model.complete(prompt),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
      }),
    ]);
    return parseGeneratedTitle(reply);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Which model titles a job: the space's background model, else its default model, else the job's own model
 * when it is one of TurnPanel's (pi), else a local model that is already loaded, so titling never loads a
 * model by itself. `complete` runs one prompt on a chosen model id.
 */
export function titleModelFor(o: {
  backgroundModel?: string;
  defaultModel?: string;
  job: { harness: string; model: string | null };
  loadedModel: () => Promise<string | undefined>;
  complete: (model: string, prompt: string) => Promise<string>;
}): BackgroundModel {
  const chosen =
    o.backgroundModel || o.defaultModel || (o.job.harness === "pi" ? o.job.model : null) || undefined;
  return {
    async complete(prompt) {
      const model = chosen ?? (await o.loadedModel());
      if (!model) throw new Error("No model is available to suggest a title.");
      return o.complete(model, prompt);
    },
  };
}
