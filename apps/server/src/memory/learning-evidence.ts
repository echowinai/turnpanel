import { createHash } from "node:crypto";
import { type JobEvent, withoutReasoning } from "@turnpanel/api";

const correction =
  /\b(?:actually|correction|instead of|from now on|always record|we decided|the correct|please always|please never)\b/i;
const directMemory = /\b(?:remember this|save (?:this|that) (?:as|to) memory)\b/i;

function excerpt(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 650);
}

export function learningEvidence(events: readonly JobEvent[]): string[] {
  const findings = new Set<string>();
  const tools = new Map<string, string>();
  const skills = new Map<string, string>();
  const used = new Set<string>();
  const failures = new Set<string>();
  let lastResult = "";
  const start = events.find((event) => event.kind === "turn.started");
  const person = !start || start.data.by.type === "person";
  for (const event of events) {
    if (event.kind === "message.user" || event.kind === "steer.user") {
      const text = excerpt(event.data.text);
      if (person && correction.test(text) && !directMemory.test(text))
        findings.add(`${event.kind === "message.user" ? "User correction" : "Steered correction"}: ${text}`);
    } else if (event.kind === "tool.started" && /(?:^|__)skills[._]use$/.test(event.data.name)) {
      const input = event.data.input as { skill?: unknown } | undefined;
      if (typeof input?.skill === "string") skills.set(event.data.callId, input.skill);
    } else if (event.kind === "tool.ended" && event.data.status === "ok" && skills.has(event.data.callId)) {
      const result = event.data.result?.structuredContent as { revision?: unknown } | undefined;
      const revision = typeof result?.revision === "number" ? ` revision ${result.revision}` : "";
      used.add(`${skills.get(event.data.callId)}${revision}`);
    } else if (event.kind === "tool.started" && event.data.category === "execute") {
      const hash = createHash("sha256")
        .update(JSON.stringify([event.data.name, event.data.input]))
        .digest("hex")
        .slice(0, 16);
      tools.set(event.data.callId, hash);
    } else if (event.kind === "tool.ended" && tools.has(event.data.callId)) {
      const signature = tools.get(event.data.callId);
      if (signature && event.data.status === "error") failures.add(signature);
      if (signature && failures.size && event.data.status === "ok") {
        const kind = failures.has(signature) ? "same execution input" : "different execution inputs";
        findings.add(
          `Runtime evidence: execution failure followed by success (${kind}; ${[...failures].slice(0, 3).join(",")} → ${signature}).`,
        );
      }
    } else if (event.kind === "message.assistant") {
      lastResult = excerpt(withoutReasoning(event.data.text));
    }
  }

  if (!findings.size) return [];
  const skillsUsed = used.size ? `\nShared skills used: ${[...used].slice(0, 3).join(", ")}` : "";
  const result = lastResult ? `\nJob result: ${lastResult}` : "";
  return [...findings]
    .slice(0, 3)
    .map((finding, index) => (index === 0 ? finding + skillsUsed + result : finding));
}
