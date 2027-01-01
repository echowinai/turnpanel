import { useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { AutomationConsent, needsMyConsent } from "../automations/AutomationConsent";
import { useAutomationsLive } from "../automations/live";
import { type OverviewSpace, resourcePath } from "./useDirectorData";

function PendingInSpace({ space, shortId }: { space: OverviewSpace; shortId: string }) {
  useAutomationsLive(space.id);
  const [hidden, setHidden] = useState<string[]>([]);
  const list = useTool(
    "automations.list",
    {},
    { space: space.id, staleTime: 0, refetchInterval: 60_000, retry: false },
  );
  if (!list.isSuccess || !list.isFetchedAfterMount) return null;
  return list.data.items.map((a) => {
    if (a.status !== "needs_consent" || !needsMyConsent(a, shortId) || !a.definition) return null;
    const key = JSON.stringify([a.id, a.consentRevision ?? a.definition]);
    if (hidden.includes(key)) return null;
    return (
      <section
        key={key}
        aria-label={a.name}
        className="mb-2 min-w-0 rounded-lg border border-line p-2 text-ui [overflow-wrap:anywhere]"
      >
        <div className="px-2 pb-2">
          <span className="text-micro text-ink-muted">{space.name} · Automation approval</span>
          <Link
            className="block font-semibold hover:underline"
            to={resourcePath(space.id, { kind: "automations", id: a.id })}
          >
            {a.name}
          </Link>
          <p className="text-ink-muted">{a.triggerSummary}</p>
        </div>
        <AutomationConsent
          automation={a}
          spaceId={space.id}
          onDismiss={() => setHidden((prev) => [...prev, key])}
        />
      </section>
    );
  });
}

export function DirectorAutomationReviews({ spaces }: { spaces: readonly OverviewSpace[] }) {
  const me = useTool("people.me", {});
  const shortId = me.data?.person.shortId;
  if (!shortId) return null;
  return (
    <div className="max-h-[min(34dvh,20rem)] overflow-y-auto overscroll-contain empty:hidden">
      {spaces
        .filter(
          (s) =>
            s.more.includes("automations") ||
            s.resources.some((r) => r.kind === "automations" && r.status === "needs_consent"),
        )
        .map((space) => (
          <PendingInSpace key={space.id} space={space} shortId={shortId} />
        ))}
    </div>
  );
}
