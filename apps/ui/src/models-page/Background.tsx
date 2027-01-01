import {
  ArrowRightIcon,
  CpuChipIcon,
  ServerStackIcon,
  SparklesIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { findHarness } from "@turnpanel/api";
import { useEffect, useRef } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { Chip, Group } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { BackgroundAgentPicker } from "./BackgroundAgentPicker";

function SpaceBackgroundCard({
  space,
  focused,
}: {
  space: ReturnType<typeof useShellSpaces>["spaces"][number];
  focused: boolean;
}) {
  const can = useCan(space);
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const cardRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (focused && cardRef.current && typeof cardRef.current.scrollIntoView === "function") {
      cardRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [focused]);

  const agent = settings.data?.backgroundAgent;
  const legacyModel = settings.data?.backgroundModel;
  const statusChip =
    agent === null
      ? { label: "Off", tone: "neutral" as const }
      : agent
        ? { label: findHarness(agent.harness)?.label ?? agent.harness, tone: "success" as const }
        : legacyModel
          ? { label: "Legacy provider", tone: "splash" as const }
          : settings.isSuccess
            ? { label: "Needs setup", tone: "warning" as const }
            : null;

  return (
    <li
      ref={cardRef}
      id={`space-${space.id}`}
      className={`relative flex flex-col overflow-hidden rounded-xl border bg-sheet transition-[border-color,box-shadow] duration-[180ms] ${
        focused
          ? "border-[color-mix(in_oklab,var(--color-sky)_52%,var(--color-line))] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-sky)_12%,transparent),0_16px_40px_-24px_var(--prism-shadow-color)] before:pointer-events-none before:absolute before:inset-x-6 before:top-0 before:h-px before:bg-(--prism-line) before:content-['']"
          : "border-line shadow-[0_12px_32px_-24px_var(--prism-shadow-color)]"
      }`}
    >
      {/* Space card header with live status & space settings crosslinks */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-[color-mix(in_oklab,var(--color-well)_46%,var(--color-sheet))] px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-line bg-sheet text-ui"
          >
            {space.icon || <span className="size-2 rounded-full bg-accent" />}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-ui font-semibold text-ink">{space.name}</h3>
              {statusChip ? <Chip tone={statusChip.tone}>{statusChip.label}</Chip> : null}
              {focused ? <Chip tone="splash">Selected space</Chip> : null}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Link
            to={`/spaces/${space.id}/settings/tools`}
            className="inline-flex h-7 items-center gap-1 rounded-sm border border-line bg-sheet px-2.5 text-micro font-medium text-ink-muted transition-colors hover:bg-wash hover:text-ink"
          >
            <WrenchScrewdriverIcon className="size-3.5" aria-hidden="true" />
            <span>Harnesses</span>
          </Link>
          <Link
            to={`/spaces/${space.id}/settings/models`}
            className="inline-flex h-7 items-center gap-1 rounded-sm border border-line bg-sheet px-2.5 text-micro font-medium text-ink-muted transition-colors hover:bg-wash hover:text-ink"
          >
            <CpuChipIcon className="size-3.5" aria-hidden="true" />
            <span>Space models</span>
          </Link>
        </div>
      </div>

      {/* Picker body */}
      <div className="p-4 sm:p-5">
        <BackgroundAgentPicker spaceId={space.id} mayEdit={can("space.settings.set")} />
      </div>
    </li>
  );
}

/**
 * Canonical settings view for background agents across all spaces (`Settings > Models > Background`).
 * Space Settings > Models, Space Memory settings, and the space setup banner all crosslink here with
 * `?space=<spaceId>` so there is one place to inspect and change background agents.
 */
export function Background() {
  const { spaces: visible } = useShellSpaces();
  const [params, setParams] = useSearchParams();
  const focusedSpaceId = params.get("space");

  // The private Director space is outside the space switcher.
  const linked = useTool(
    "spaces.get",
    {},
    {
      space: focusedSpaceId ?? undefined,
      enabled: !!focusedSpaceId && !visible.some((s) => s.id === focusedSpaceId),
      retry: false,
    },
  );
  const spaces =
    linked.data?.kind === "director" && linked.data.id === focusedSpaceId
      ? [...visible, linked.data]
      : visible;
  // Put the linked space first when navigating from a specific space so it is immediately in focus.
  const ordered =
    focusedSpaceId && spaces.some((s) => s.id === focusedSpaceId)
      ? [...spaces.filter((s) => s.id === focusedSpaceId), ...spaces.filter((s) => s.id !== focusedSpaceId)]
      : spaces;

  return (
    <Group
      title="Background agents"
      note="Reviews corrections and verified fixes for shared memories and skills. Background turns run in a separate folder with no TurnPanel tools and use the selected account's usage limits."
    >
      {/* Overview & crosslink strip */}
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-sky)_7%,var(--color-sheet)),color-mix(in_oklab,var(--color-well)_55%,var(--color-sheet)))] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-sm border border-[color-mix(in_oklab,var(--color-sky)_32%,transparent)] bg-[color-mix(in_oklab,var(--color-sky)_12%,var(--color-sheet))] text-rail-active"
          >
            <SparklesIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-ui font-semibold text-ink">One place for every space's background work</p>
            <p className="mt-0.5 text-micro text-ink-muted">
              Pick a signed-in agent and model per space, or turn background upkeep off. Need a custom
              endpoint for Pi? Add it in Providers.
            </p>
          </div>
        </div>
        <Link
          to="/settings/models?tab=providers"
          className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-sm border border-line bg-sheet px-3 text-micro font-medium text-ink transition-colors hover:bg-wash"
        >
          <ServerStackIcon className="size-3.5 text-ink-muted" aria-hidden="true" />
          <span>Providers & custom models</span>
          <ArrowRightIcon className="size-3 text-ink-subtle" aria-hidden="true" />
        </Link>
      </div>

      {/* Quick space switcher when managing multiple spaces */}
      {spaces.length > 1 ? (
        <nav className="flex flex-wrap items-center gap-1.5" aria-label="Jump to space">
          {spaces.map((s) => {
            const active = focusedSpaceId === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setParams({ tab: "background", space: s.id }, { replace: true })}
                className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-micro font-medium transition-colors ${
                  active
                    ? "border-[color-mix(in_oklab,var(--color-sky)_45%,transparent)] bg-[color-mix(in_oklab,var(--color-sky)_14%,var(--color-sheet))] text-rail-active"
                    : "border-line bg-well/70 text-ink-muted hover:bg-wash hover:text-ink"
                }`}
              >
                {s.icon ? <span aria-hidden="true">{s.icon}</span> : null}
                <span>{s.name}</span>
              </button>
            );
          })}
          {focusedSpaceId ? (
            <button
              type="button"
              onClick={() => setParams({ tab: "background" }, { replace: true })}
              className="px-2 text-micro text-ink-subtle hover:text-ink"
            >
              Clear highlight
            </button>
          ) : null}
        </nav>
      ) : null}

      {ordered.length === 0 ? (
        <p className="text-ui text-ink-muted">There are no spaces yet.</p>
      ) : (
        <ul aria-label="Background agent by space" className="flex flex-col gap-4">
          {ordered.map((space) => (
            <SpaceBackgroundCard key={space.id} space={space} focused={focusedSpaceId === space.id} />
          ))}
        </ul>
      )}
    </Group>
  );
}
