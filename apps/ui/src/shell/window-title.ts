/**
 * The browser tab and window title (screens.md §2): the organization, then the space, then TurnPanel
 * ("Acme Studio - Garden Shop - TurnPanel"), and the open job after it. A part with no value is left out with
 * its dash, so outside a space in an unnamed organization it is TurnPanel alone. On Personal the instance's name
 * stands where the organization's does.
 */
export function windowTitle(parts: {
  organization?: string | null;
  space?: string | null;
  job?: string | null;
}): string {
  return [parts.organization, parts.space, "TurnPanel", parts.job]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(" - ");
}

/**
 * The organization (on Personal, the instance) the title names, from the public sign-in methods answer: none while
 * it has no name.
 */
export function titleOrganization(methods: { organization?: string | null } | undefined): string | undefined {
  return methods?.organization?.trim() || undefined;
}
