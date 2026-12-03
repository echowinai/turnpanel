import type { Space } from "@turnpanel/api";
import { imageBehind } from "./image";

/** "Later" puts the prompt to update a space's base image off for a day. */
export const SNOOZE_MS = 24 * 60 * 60_000;
/** A security or critical release (its manifest's `release.security`) can be put off for an hour at most. */
export const SECURITY_SNOOZE_MS = 60 * 60_000;

/** One space's "Later": which version it put off, and when. A newer version asks again at once. */
export interface Snooze {
  version: string;
  at: number;
}
export type Snoozes = Record<string, Snooze>;

/**
 * When the prompt for `version` comes back, or null when it isn't put off. The length is worked out from when
 * "Later" was pressed, so a release learnt to be a security one after the fact is held to the shorter wait.
 */
export function snoozedUntil(
  snooze: Snooze | undefined,
  version: string,
  security: boolean,
  now: number,
): number | null {
  if (!snooze || snooze.version !== version) return null;
  const until = snooze.at + (security ? SECURITY_SNOOZE_MS : SNOOZE_MS);
  return now < until ? until : null;
}

/**
 * What a person sees about a space's base image: nothing when it is up to date (or has no VM); otherwise the
 * quiet indicator always, with the update action only for someone allowed to update the space (a space admin or
 * an organization admin), who also gets the prompt unless they put it off. Everyone else is told to ask an admin.
 */
export type ImageReminder =
  | { behind: false }
  | {
      behind: true;
      from: string;
      to: string;
      security: boolean;
      mayUpdate: boolean;
      /** Whether the prompt shows now. */
      prompt: boolean;
      /** When a put-off prompt comes back, for a timer; null when it isn't put off. */
      snoozedUntil: number | null;
    };

export function imageReminder(
  space: Pick<Space, "kind" | "imageVersion" | "latestImageVersion" | "latestImageRelease">,
  o: { mayUpdate: boolean; snooze?: Snooze | undefined; now: number },
): ImageReminder {
  if (!imageBehind(space) || !space.imageVersion || !space.latestImageVersion) return { behind: false };
  const security = space.latestImageRelease?.security === true;
  const until = o.mayUpdate ? snoozedUntil(o.snooze, space.latestImageVersion, security, o.now) : null;
  return {
    behind: true,
    from: space.imageVersion,
    to: space.latestImageVersion,
    security,
    mayUpdate: o.mayUpdate,
    prompt: o.mayUpdate && until === null,
    snoozedUntil: until,
  };
}

/** The words for a space that is behind, for its rail tile and its settings. */
export function reminderWords(r: Extract<ImageReminder, { behind: true }>): string {
  const what = r.security ? "a security update to its base image" : "a base image update";
  return r.mayUpdate ? `${what} is available` : `${what} is available. Ask an admin to update this space`;
}
