import { toolPresentation } from "@turnpanel/api";
import { useEffect, useMemo, useState } from "react";
import { JobOrbit } from "./JobOrbit";
import type { Snapshot, ToolCall, TranscriptStore } from "./transcript";
import { useStreamedText } from "./useJobTranscript";

function ProgressText({ store, id }: { store: TranscriptStore; id: string }) {
  const text = useStreamedText(store, `a:${id}`).slice(0, 160).trim().replace(/\s+/g, " ");
  return <span aria-live="off">{text ? text.slice(0, 140) : "Working…"}</span>;
}

function action(call: ToolCall) {
  // Resolve wrapped TurnPanel calls, but keep arguments, commands and output out of the live line.
  const label = toolPresentation({
    name: call.name,
    title: call.title,
    status: call.status,
    input: call.input,
  });
  if (label.source === "turnpanel") return label.title.replace(/…$/, "");
  if (call.category === "execute") return "Running a command";
  if (call.category === "think") return "Thinking";
  return `Running ${label.toolName}`;
}

export function DirectorProgress({
  snapshot,
  store,
  onStop,
}: {
  snapshot: Snapshot;
  store?: TranscriptStore | undefined;
  onStop: () => unknown;
}) {
  const actions = useMemo(() => {
    const running = new Set<string>();
    for (const item of snapshot.items) {
      if (item.type === "tool" && item.status === "running" && item.name !== "agent.activity")
        running.add(action(item));
    }
    return [...running];
  }, [snapshot.items]);
  const [index, setIndex] = useState(0);
  const rotate = actions.length > 1;
  useEffect(() => {
    if (!rotate) return;
    const timer = setInterval(() => {
      if (!document.hidden) setIndex((i) => i + 1);
    }, 2400);
    return () => clearInterval(timer);
  }, [rotate]);
  const last = snapshot.items.at(-1);
  const progress =
    last?.type === "assistant" &&
    (!last.complete || last.phase === "commentary") &&
    !snapshot.modelLoading &&
    !actions.length;
  const label = snapshot.modelLoading
    ? `Loading ${snapshot.modelLoading.model}`
    : actions.length
      ? actions[index % actions.length]
      : last?.type === "assistant" && !last.complete
        ? "Writing"
        : "Thinking";
  return (
    <div className="flex min-w-0 items-center gap-2 px-1 text-ui text-ink-muted">
      <JobOrbit compact />
      <span role="status" aria-live={progress ? "off" : "polite"} className="min-w-0 flex-1 truncate">
        {progress && store ? <ProgressText store={store} id={last.messageId} /> : `${label}…`}
      </span>
      <button
        type="button"
        onClick={() => void onStop()}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 font-medium text-ink hover:bg-wash coarse:h-11"
      >
        <span aria-hidden="true" className="size-2 rounded-[2px] bg-error-ink" />
        Stop
      </button>
    </div>
  );
}
