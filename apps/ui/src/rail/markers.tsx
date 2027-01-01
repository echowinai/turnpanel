import { runsOnHost, type Space } from "@turnpanel/api";
import { useCan } from "../api/capabilities";
import type { RailMarker } from "../api/stream-events";
import { imageReminder, reminderWords } from "../spaces/image-reminder";
import { isOffline } from "../spaces/status";

export const NO_MARKER: RailMarker = { attention: 0, running: false, offline: false };

/** The effective marker for a space: the stream's word, plus what spaces.list already says about its VM. */
export function markerFor(space: Space, markers: Record<string, RailMarker>): RailMarker {
  const fromStream = markers[space.id] ?? NO_MARKER;
  return { ...fromStream, offline: fromStream.offline || isOffline(space) };
}

/** The migration making this space, while it isn't done (space-migration.md section 6); null otherwise. */
export function migrationOf(space: Space): NonNullable<Space["migration"]> | null {
  const m = space.migration;
  return m && m.state !== "done" && m.state !== "cancelled" ? m : null;
}

/** A migration's progress in words: "migrating, copying files" or "migration failed". */
export function migrationWords(space: Space): string | null {
  const m = migrationOf(space);
  if (!m) return null;
  if (m.state === "failed") return "migration failed";
  return m.step ? `migrating, ${m.step}` : "migrating";
}

/** Plain words for screen readers and tooltips: what the space is and why it has a marker. */
export function describeSpace(space: Space, marker: RailMarker, image?: string): string {
  const parts: string[] = [space.name];
  if (runsOnHost(space)) parts.push("runs directly on this computer, not in a sandbox");
  const migrating = migrationWords(space);
  if (migrating) parts.push(migrating);
  if (marker.offline) parts.push(marker.offlineSince ? `offline since ${marker.offlineSince}` : "offline");
  if (marker.attention > 0) parts.push(`${marker.attention} waiting for you`);
  else if (marker.running) parts.push("work running");
  if (image) parts.push(image);
  return parts.join(", ");
}

/** Compact rail tiles reserve the corner inside the selection border. */
export function Marker({ marker, compact = false }: { marker: RailMarker; compact?: boolean }) {
  if (compact) {
    const { attention, running } = marker;
    if (!attention && !running) return null;
    const signal =
      attention > 1
        ? "top-1 right-1.5 text-[10px] leading-none font-bold tabular-nums text-warning-ink"
        : `top-1.5 right-1.5 size-1.5 rounded-full ${attention ? "bg-warning" : "border-[1.5px] border-accent motion-safe:animate-pulse"}`;
    return (
      <span
        data-marker={attention ? "attention" : "running"}
        aria-hidden="true"
        className={`pointer-events-none absolute ${signal}`}
      >
        {attention > 1 ? (attention > 9 ? "9+" : attention) : null}
      </span>
    );
  }
  if (marker.attention > 0) {
    return (
      <span
        data-marker="attention"
        aria-hidden="true"
        className={`flex min-w-3 items-center justify-center rounded-full bg-warning text-micro font-semibold leading-none text-[oklch(25%_0.04_62)] ring-4 ring-[color-mix(in_oklab,var(--color-warning)_25%,transparent)] ${
          marker.attention > 1 ? "h-[18px] min-w-[18px] px-1" : "size-3"
        }`}
      >
        {marker.attention > 1 ? marker.attention : null}
      </span>
    );
  }
  if (marker.running) {
    return <span data-marker="running" aria-hidden="true" className="working-glow size-3 rounded-full" />;
  }
  return null;
}

/**
 * The "Migrating" chip on a space a migration is making (space-migration.md section 6). Its progress is in the
 * tile's tooltip and accessible name; `compact` is the small form drawn over a rail tile's icon.
 */
export function MigratingChip({ space, compact = false }: { space: Space; compact?: boolean }) {
  const m = migrationOf(space);
  if (!m) return null;
  const failed = m.state === "failed";
  const tone = failed
    ? "bg-[color-mix(in_oklab,var(--color-error)_22%,var(--color-sheet))] text-error-ink"
    : "bg-[color-mix(in_oklab,var(--color-sky)_22%,var(--color-sheet))] text-ink";
  return (
    <span
      data-migrating={m.state}
      aria-hidden="true"
      className={`shrink-0 whitespace-nowrap rounded-full font-semibold ${tone} ${
        compact ? "px-1 text-[9px] leading-[14px]" : "inline-flex h-5 items-center px-2 text-micro"
      }`}
    >
      {failed ? "Failed" : "Migrating"}
    </span>
  );
}

/**
 * Whether a space's base image is behind, for its rail and list rows: the words for its accessible name (an update
 * is available, or ask an admin) and whether it is a security release. Whether the prompt was put off doesn't
 * matter here: the dot stays until the space is updated.
 */
export function useImageMarker(space: Space): { words: string; security: boolean } | null {
  const can = useCan(space);
  const image = imageReminder(space, { mayUpdate: can("space.image.update"), now: 0 });
  return image.behind ? { words: reminderWords(image), security: image.security } : null;
}

/**
 * The quiet dot on a space whose base image is behind (base-image.md section 5, "Reminding"): small and still,
 * below the louder markers, in the warning colour only for a security release. It stays until the space updates.
 */
export function ImageUpdateDot({ security, className = "" }: { security: boolean; className?: string }) {
  return (
    <span
      data-image-behind={security ? "security" : ""}
      aria-hidden="true"
      className={`pointer-events-none size-2 shrink-0 rounded-full ring-2 ring-sheet ${
        security ? "bg-warning" : "bg-splash"
      } ${className}`}
    />
  );
}
