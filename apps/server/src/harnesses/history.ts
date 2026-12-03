import type { JobLaunch, PastMessage } from "./types.js";

/** What a harness is told about a conversation it didn't have itself (an imported job, or one taken over). */
export const CARRIED_OVER =
  "The messages that follow are this conversation so far, carried over from an earlier session of this job " +
  "that can't be resumed here (an earlier version of TurnPanel, or another person's account before a takeover). " +
  "Each earlier reply's tool calls are named in a [Steps taken: ...] line; their results aren't available, so " +
  "read files or run commands again when you need them. Continue the conversation from the last message.";

/** The transcript a new session should start from: only for a job with no session of this harness's own. */
export function historyFor(
  job: Pick<JobLaunch, "history" | "resumeFrom" | "forkFrom">,
): PastMessage[] | undefined {
  return !job.forkFrom && !job.resumeFrom && job.history?.length ? job.history : undefined;
}

/** The transcript as text ahead of the first message, for a harness that can't be given it as its own session. */
export function transcriptPreamble(history: readonly PastMessage[]): string {
  const said = history.map((m) => `${m.role === "user" ? "Person" : "Assistant"}: ${m.text}`).join("\n\n");
  return `${CARRIED_OVER}\n\n<conversation>\n${said}\n</conversation>`;
}
