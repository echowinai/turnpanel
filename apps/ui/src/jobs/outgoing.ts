import type { Item } from "./transcript";

/**
 * A message this page sent that the transcript doesn't show yet: still being delivered (the harness may be
 * starting), or queued behind a running turn or a starting harness.
 */
export interface Outgoing {
  id: string;
  text: string;
  state: "sending" | "queued";
  /** How many of the person's messages the transcript held when this one was sent. */
  after: number;
}

/**
 * The outgoing messages the transcript hasn't caught up with. Each of the person's messages that arrived after one
 * was sent, with the same text, settles it, oldest first, and settles no other.
 */
export function stillOutgoing(items: readonly Item[], outgoing: readonly Outgoing[]): Outgoing[] {
  if (outgoing.length === 0) return [];
  const sent = items.flatMap((i) => (i.type === "user" ? [i.text] : []));
  const used = new Set<number>();
  return outgoing.filter((o) => {
    const at = sent.findIndex((text, i) => i >= o.after && !used.has(i) && text === o.text);
    if (at < 0) return true;
    used.add(at);
    return false;
  });
}

export const userMessageCount = (items: readonly Item[]): number =>
  items.reduce((n, i) => (i.type === "user" ? n + 1 : n), 0);
