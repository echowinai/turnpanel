import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import type { DirectorStatus } from "@turnpanel/api";
import { memo, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Button, IconButton } from "../design/button";
import { useVoiceReviews, type VoiceReview } from "./useVoiceReviews";

export const VoiceReviews = memo(function VoiceReviews({
  status,
  onReview,
  compact,
}: {
  status: DirectorStatus;
  compact: boolean;
  onReview: () => void;
}) {
  const { personId, items } = useVoiceReviews(status);
  return personId ? (
    <ReviewQueue key={personId} personId={personId} items={items} compact={compact} onReview={onReview} />
  ) : null;
});

function ignored(key: string) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function ReviewQueue({
  personId,
  items,
  onReview,
  compact = false,
}: {
  personId: string;
  compact?: boolean;
  items: VoiceReview[];
  onReview: () => void;
}) {
  const navigate = useNavigate();
  const prefix = `turnpanel.voice.ignore.${encodeURIComponent(personId)}.`;
  const [hidden, setHidden] = useState(new Set<string>());
  const [selected, select] = useState<string>();
  const row = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key?.startsWith(prefix)) setHidden((prev) => new Set(prev));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [prefix]);
  const open = items.filter((item) => !hidden.has(item.key) && !ignored(prefix + item.key));
  const index = Math.max(
    0,
    open.findIndex((item) => item.key === selected),
  );
  const item = open[index];
  if (!item) return null;
  const step = (by: number) => select(open[(index + by + open.length) % open.length]?.key);
  const ignore = () => {
    try {
      localStorage.setItem(prefix + item.key, "1");
    } catch {
      /* Still hidden for this session. */
    }
    setHidden((prev) => new Set(prev).add(item.key));
    const pill = row.current?.closest("[data-voice-pill]");
    if (open.length > 1) step(1);
    requestAnimationFrame(() =>
      (
        row.current?.querySelector<HTMLButtonElement>("button[data-review]") ?? pill?.querySelector("button")
      )?.focus(),
    );
  };
  const review = (
    <Button
      size="sm"
      variant="tonal"
      data-review=""
      className={compact ? "shrink-0" : "flex-1"}
      onClick={() => {
        select(item.key);
        onReview();
        void navigate(item.route);
      }}
    >
      Review
    </Button>
  );
  return (
    <fieldset
      ref={row}
      aria-label="Waiting for you"
      className="mx-1 flex min-w-0 flex-col gap-0.5 rounded-[18px] border border-warning/35 bg-warning/10 px-2 py-1"
    >
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1 pl-1.5" aria-live="polite" aria-atomic="true">
          <div className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
            <span className="truncate">{item.kind}</span>
            <span className="shrink-0 font-mono text-micro font-medium tabular-nums">
              {index + 1} of {open.length}
            </span>
          </div>
          <div className="truncate text-micro text-ink-muted" title={item.context}>
            {item.context}
          </div>
        </div>
        {open.length > 1 ? (
          <>
            {!compact && (
              <IconButton label="Previous review" className="size-9 coarse:size-11" onClick={() => step(-1)}>
                <ChevronLeftIcon aria-hidden className="size-5" />
              </IconButton>
            )}
            <IconButton label="Next review" className="size-9 coarse:size-11" onClick={() => step(1)}>
              <ChevronRightIcon aria-hidden className="size-5" />
            </IconButton>
          </>
        ) : null}
        {compact && review}
      </div>
      {!compact && (
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="flex-1"
            title="Hide only in your voice widget"
            onClick={ignore}
          >
            Ignore
          </Button>
          {review}
        </div>
      )}
    </fieldset>
  );
}
