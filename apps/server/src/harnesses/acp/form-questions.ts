import { isObject, type Json, list, obj, str } from "../streams.js";

/** One question of a form elicitation that asks multiple-choice questions, as TurnPanel asks it (`question.asked`). */
export interface FormQuestion {
  /** The form property that takes the choice. */
  key: string;
  text: string;
  header?: string;
  choices: { value: string; label: string; description: string }[];
  multi: boolean;
  /** The property that takes a typed answer (Claude Code's `<key>_custom`, Codex's `<key>_note`). */
  noteKey?: string;
  /** The choice a typed answer goes with (Codex's "None of the above"), left out of the choices shown. */
  otherValue?: string;
}

const choicesOf = (schema: Json | undefined): { value: string; label: string; description: string }[] =>
  [...list(schema, "oneOf"), ...list(schema, "anyOf")].filter(isObject).flatMap((c) => {
    const value = str(c, "const");
    return value
      ? [{ value, label: str(c, "title") ?? value, description: str(c, "description") ?? "" }]
      : [];
  });

/**
 * The questions a form elicitation asks, when it is one that only asks them: Claude Code's AskUserQuestion through
 * claude-agent-acp (`question_<n>` with its choices, `question_<n>_custom` for a typed answer) and Codex's
 * `request_user_input` through codex-acp (`<id>` with its choices and "None of the above", `<id>_note`). Each
 * property is a choice (a string with `oneOf`, or an array whose items have `anyOf`) or the typed answer of one.
 * Undefined for any other form, which is shown as the form it is.
 */
export function questionsOfForm(params: Json): FormQuestion[] | undefined {
  const schema = obj(params, "requestedSchema");
  const properties = obj(schema, "properties");
  if (!properties) return undefined;
  const message = str(params, "message");
  const questions: FormQuestion[] = [];
  const notes = new Map<string, string>();
  for (const [key, raw] of Object.entries(properties)) {
    if (!isObject(raw)) return undefined;
    const codex = obj(obj(raw, "_meta"), "codex");
    const noteOf = str(codex, "questionId") ?? /^(.+)_(custom|note)$/.exec(key)?.[1];
    const multi = str(raw, "type") === "array";
    const choices = choicesOf(multi ? obj(raw, "items") : raw);
    if (choices.length > 0) {
      const other = choices.find((c) => /^none of the above$/i.test(c.value));
      const title = str(raw, "title");
      const description = str(raw, "description");
      // Codex names the question in `title` and its header in `description`; Claude Code the other way round, with
      // a single question's text in the message.
      const text = codex ? title : (description ?? (Object.keys(properties).length <= 2 ? message : title));
      if (!text) return undefined;
      questions.push({
        key,
        text,
        ...((codex ? description : title) ? { header: (codex ? description : title) as string } : {}),
        choices: choices.filter((c) => c !== other),
        multi,
        ...(other ? { otherValue: other.value } : {}),
      });
    } else if (noteOf && str(raw, "type") === "string") {
      notes.set(noteOf, key);
    } else {
      return undefined;
    }
  }
  if (questions.length === 0) return undefined;
  for (const q of questions) {
    const note = notes.get(q.key);
    if (note) q.noteKey = note;
    notes.delete(q.key);
  }
  // A typed answer for no question here: not a form of questions after all.
  if (notes.size > 0) return undefined;
  return questions;
}

/**
 * The form's content for a person's answer to one question: the choice it names, or with `multi` the choices joined
 * with ", ", and anything else as the typed answer. Undefined when it names no choice and the question takes none.
 */
export function formAnswer(q: FormQuestion, answer: string): Json | undefined {
  const text = answer.trim();
  const exact = q.choices.find((c) => c.label === text || c.value === text);
  if (exact) return { [q.key]: q.multi ? [exact.value] : exact.value };
  if (q.multi) {
    const joined = `, ${text}, `;
    const picked = q.choices.filter((c) => joined.includes(`, ${c.label}, `));
    if (picked.length > 0) {
      const rest = picked.reduce((t, c) => t.replace(c.label, ""), text).replace(/^[,\s]+|[,\s]+$/g, "");
      if (rest && !q.noteKey) return undefined;
      return { [q.key]: picked.map((c) => c.value), ...(rest && q.noteKey ? { [q.noteKey]: rest } : {}) };
    }
  }
  if (!q.noteKey || !text) return undefined;
  return { ...(q.otherValue ? { [q.key]: q.multi ? [q.otherValue] : q.otherValue } : {}), [q.noteKey]: text };
}
