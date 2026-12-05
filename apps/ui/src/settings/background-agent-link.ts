export const BACKGROUND_AGENT_SECTION = "background-agent";

export function backgroundAgentSettingsPath(spaceId: string) {
  return `/spaces/${spaceId}/settings/models#${BACKGROUND_AGENT_SECTION}`;
}
