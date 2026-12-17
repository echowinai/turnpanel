import type { ApiClient } from "../api/client";

// Only narrate short, unformatted final messages. Never send a second model the job history.
export function narration(text: string) {
  const value = text.trim();
  if (
    !value ||
    value.length > 240 ||
    /[<>|`#*_@/\\{}[\]]|https?:|password|secret|token|api key|\b[A-Za-z0-9-]{24,}\b/i.test(value)
  )
    return "Director replied. See the details in chat.";
  return value;
}

export async function localTurn(
  api: Pick<ApiClient, "callTool">,
  space: string,
  jobId: string,
  text: string,
  signal: AbortSignal,
) {
  const opts = { space, signal };
  const before = await api.callTool("jobs.get", { jobId, latest: true, limit: 1 }, opts);
  let afterSeq = before.events.at(-1)?.seq ?? 0;
  const current = await api.callTool("director.get", {}, { signal });
  if (!current.enabled || current.jobId !== jobId || current.spaceId !== space || current.state === "paused")
    throw new Error("Director changed. Review your message in the current conversation.");
  signal.throwIfAborted();
  // Aborting observation never sends jobs.stop, nor do we retry a send after a network error.
  const { delivered } = await api.callTool("jobs.send", { jobId, message: { text } }, opts);
  if (delivered !== "turn") return "Director received your follow-up. Watch the conversation for updates.";
  let turn: string | undefined;
  let answer = "";
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const page = await api.callTool("jobs.get", { jobId, afterSeq, limit: 200 }, opts);
    for (const event of page.events) {
      if (event.seq <= afterSeq) continue;
      afterSeq = event.seq;
      if (event.kind === "message.user" && event.data.text === text && !turn) turn = event.turnId;
      if (!turn || event.turnId !== turn) continue;
      if (
        event.kind === "approval.requested" ||
        event.kind === "question.asked" ||
        event.kind === "elicitation.requested"
      )
        return "Director needs your input on screen.";
      if (event.kind === "steer.user") return "The conversation changed. See the reply in chat.";
      if (event.kind === "message.assistant") answer = event.data.text;
      if (event.kind === "turn.ended") {
        if (event.data.outcome !== "done") return "The turn ended early. Check Director for details.";
        return narration(answer);
      }
    }
    if (!page.more) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "Check Director for the latest update.";
}
