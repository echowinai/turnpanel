import type { Space } from "@turnpanel/api";

/** Versions are dated names such as base-2026.10.1; compare their numbers part by part. */
export const compareVersions = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

/** How far behind the newest image on this node a space is, in versions this node still has. */
export function behindBy(
  current: string | null,
  latest: string | null | undefined,
  kept: string[] | undefined,
) {
  if (!current || !latest || current === latest) return 0;
  if (!kept) return 1;
  const newer = new Set([...kept, latest].filter((v) => compareVersions(v, current) > 0));
  return Math.max(1, newer.size);
}

/** Whether a regular space runs an older base image than the newest on its node, so it should be updated. */
export function imageBehind(space: Pick<Space, "kind" | "imageVersion" | "latestImageVersion">): boolean {
  return Boolean(
    space.kind === "regular" &&
      space.imageVersion &&
      space.latestImageVersion &&
      compareVersions(space.latestImageVersion, space.imageVersion) > 0,
  );
}
