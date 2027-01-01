import type { Responder } from "./Approvals";
import type { RequestHost } from "./RequestCard";
import type { Item } from "./transcript";

export type Pending = Extract<Item, { type: "approval" | "question" | "elicitation" | "request" }>;
/** Whether this unanswered approval, question or request is this person's to answer (and so is shown to them here). */
export function isPendingForYou(
  item: Item,
  responder: Pick<Responder, "mayAnswer">,
  host: Pick<RequestHost, "personId" | "mayInstall" | "mayCleanup">,
): item is Pending {
  if (item.type === "approval") return !item.resolved && responder.mayAnswer(item.forPerson);
  if (item.type === "question" || item.type === "elicitation") return !item.resolved && responder.mayAnswer();
  if (item.type === "request") {
    if (item.resolved || item.request.kind === "worker_need") return false;
    if (item.request.kind === "job_cleanup") return host.mayCleanup;
    if (item.request.kind === "director_confirm") return responder.mayAnswer();
    return item.request.kind === "app_install" ? host.mayInstall : item.request.runAs.id === host.personId;
  }
  return false;
}

/**
 * What waits on this person: the unanswered approvals, questions and requests they can answer themselves, in the
 * order the job asked. Ones only someone else can answer stay in the chat alone.
 */
export function pendingForYou(
  items: readonly Item[],
  responder: Pick<Responder, "mayAnswer">,
  host: Pick<RequestHost, "personId" | "mayInstall" | "mayCleanup">,
): Pending[] {
  return items.filter((i): i is Pending => isPendingForYou(i, responder, host));
}
