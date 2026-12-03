import { ExclamationTriangleIcon } from "@heroicons/react/16/solid";
import type { ModelEntry } from "./availability";
import { longContextWarning } from "./long-context";

/**
 * v1's quiet caution above the composer: no box, one line in warning ink. `model` is the job's model as
 * `models.list` gives it (undefined for a harness's own model, which this says nothing about) and `messages`
 * counts the thread's user and assistant messages.
 */
export function LongContextWarning({
  model,
  messages,
  onNewJob,
}: {
  model: Pick<ModelEntry, "kind" | "name" | "quantisation" | "contextLength"> | undefined;
  messages: number;
  onNewJob?: () => void;
}) {
  const text = longContextWarning(model, messages);
  if (!text) return null;
  return (
    <p
      role="status"
      className="fade-in flex items-start gap-2 px-4 pt-2 text-micro leading-snug text-warning-ink"
    >
      <ExclamationTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {text}
        {onNewJob ? (
          <>
            {" "}
            <button
              type="button"
              onClick={onNewJob}
              className="font-semibold text-splash-ink hover:underline"
            >
              New job
            </button>
          </>
        ) : null}
      </span>
    </p>
  );
}
