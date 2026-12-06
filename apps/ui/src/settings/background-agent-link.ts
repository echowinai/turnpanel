export const BACKGROUND_AGENT_SECTION = "background-agent";

/** Canonical Settings > Models > Background link, pre-focused on one space. */
export function backgroundAgentSettingsPath(spaceId: string) {
  return `/settings/models?tab=background&space=${encodeURIComponent(spaceId)}`;
}
