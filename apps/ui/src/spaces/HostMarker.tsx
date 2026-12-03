import { ComputerDesktopIcon } from "@heroicons/react/24/outline";
import { runsOnHost, type Space } from "@turnpanel/api";
import { Tip } from "../design/tip";

/** Computer and local spaces run directly on their node's computer, with no VM around them. */
export const onHost = (space: Pick<Space, "kind">): boolean => runsOnHost(space);

/** The host marker (screens.md §6): on every job, composer, app, skill and automation of a space on the host. */
export function HostMarker({ nodeName, className = "" }: { nodeName?: string; className?: string }) {
  const where = nodeName ? ` on ${nodeName}` : "";
  return (
    <Tip label={`Runs directly on the host computer${where}, not in a sandbox.`} side="top">
      <span
        className={`inline-flex h-6 items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] px-2 text-micro font-medium text-warning-ink ${className}`}
      >
        <ComputerDesktopIcon aria-hidden="true" className="size-4" />
        Host
        <span className="sr-only">{`: runs directly on the host computer${where}`}</span>
      </span>
    </Tip>
  );
}

/** The banner's sentence: short, and it names no computer (the space's header already says where it runs). */
export function hostBannerWords(space: Pick<Space, "kind" | "name">): string {
  const who = space.name;
  return `${who} isn't sandboxed: its jobs can read and change anything your user account can.`;
}

/** The banner shown always inside a space on the host (screens.md §6): facts, no alarm. */
export function HostBanner({ space }: { space: Pick<Space, "kind" | "name"> }) {
  return (
    <div
      role="note"
      className="mx-4 mt-4 flex items-center gap-2.5 rounded-md bg-[color-mix(in_oklab,var(--color-warning)_11%,var(--color-sheet))] px-3 py-2 text-ui text-ink sm:mx-6"
    >
      <ComputerDesktopIcon aria-hidden="true" className="size-4 shrink-0 text-warning-ink" />
      <p>{hostBannerWords(space)}</p>
    </div>
  );
}
