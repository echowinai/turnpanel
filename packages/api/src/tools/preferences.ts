import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * A person's own choices about how TurnPanel shows things, kept on the server so they follow the person to every
 * device they sign in on (screens.md section 7, Settings > Chat). What belongs to one browser stays in This device.
 */
export const personPreferences = z.object({
  /** Show file edits and writes open in a job's chat, so their diffs are in view without a click. Off by default. */
  expandEdits: z.boolean(),
  /** Guided tour version finished or explicitly dismissed, across devices. Zero means unseen. */
  walkthroughVersion: z.number().int().nonnegative(),
  /**
   * Type the harness's suggested reply into an empty composer once a turn ends, selected, ready to send or replace.
   * Off, suggestions aren't shown at all. On by default.
   */
  prefillSuggestions: z.boolean(),
});
export type PersonPreferences = z.infer<typeof personPreferences>;

export const DEFAULT_PREFERENCES: PersonPreferences = {
  expandEdits: false,
  prefillSuggestions: true,
  walkthroughVersion: 0,
};

export const preferencesGet = defineTool({
  name: "preferences.get",
  annotations: { readOnlyHint: true },
  description:
    "Get your own display preferences, such as whether file edits and writes show expanded in a job's chat. They are kept per person and apply on every device.",
  input: z.object({}),
  output: personPreferences,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const preferencesSet = defineTool({
  name: "preferences.set",
  description:
    "Change your own display preferences. Give only the ones to change; the rest stay as they are.",
  input: personPreferences.partial(),
  output: personPreferences,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const searchHistoryLimit = 512;
export const searchHistoryMaxAge = 90 * 24 * 60 * 60 * 1000;

const searchItem = z.object({
  type: z.enum(["job", "space", "app", "file", "skill", "settings", "action", "terminal"]),
  id: z.string().min(1).max(4096),
  spaceId: z.string().min(1).max(128).optional(),
});
const searchOpen = searchItem.extend({ at: z.number().int().nonnegative() });
export type SearchItem = z.infer<typeof searchItem>;
export type SearchOpen = z.infer<typeof searchOpen>;
export const searchHistory = z.object({ items: z.array(searchOpen).max(searchHistoryLimit) });

export const searchHistoryGet = defineTool({
  name: "search.history.get",
  description: "Read your own recently opened item identifiers for ranking quick search.",
  annotations: { readOnlyHint: true },
  input: z.object({}),
  output: searchHistory,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const searchHistoryRecord = defineTool({
  name: "search.history.record",
  auditSuccess: false,
  description: "Remember an item you opened for your own quick search ranking.",
  input: z.object({ items: z.array(searchItem).min(1).max(4) }),
  output: z.object({}),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const searchHistoryClear = defineTool({
  name: "search.history.clear",
  description: "Clear your own quick search history on all devices.",
  input: z.object({}),
  output: z.object({}),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});
