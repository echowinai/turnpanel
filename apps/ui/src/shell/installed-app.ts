import { useEffect } from "react";
import { useSignInMethods } from "../auth/turnpanel";

/**
 * What iOS names and shows the app when someone adds it to the home screen (screens.md section 7, "Installed
 * app"). The manifest and the apple-touch icon itself come from the server with the organization's name and logo;
 * the page's title meta and the icon link are the parts iOS reads from the page, so they follow it here.
 */
export const DEFAULT_APP_TITLE = "TurnPanel";

export function installedApp(input: {
  organization: string | null | undefined;
  logoUrl: string | null | undefined;
}): {
  title: string;
  touchIcon: string;
} {
  const version = input.logoUrl ? new URL(input.logoUrl, "http://x").searchParams.get("v") : null;
  return {
    title: input.organization?.trim() || DEFAULT_APP_TITLE,
    // A new address whenever the logo changes, so a copy the browser kept is never what gets installed.
    touchIcon: version ? `/apple-touch-icon.png?v=${encodeURIComponent(version)}` : "/apple-touch-icon.png",
  };
}

/** Points the page's title meta and apple-touch icon link at the app's name and icon. */
export function applyInstalledApp(doc: Document, app: { title: string; touchIcon: string }): void {
  const head = doc.head;
  let title = head.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]');
  if (!title) {
    title = doc.createElement("meta");
    title.name = "apple-mobile-web-app-title";
    head.append(title);
  }
  title.content = app.title;
  let icon = head.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
  if (!icon) {
    icon = doc.createElement("link");
    icon.rel = "apple-touch-icon";
    head.append(icon);
  }
  icon.setAttribute("href", app.touchIcon);
}

/** Keeps the installed app's name and icon on the organization's. Renders nothing; mounted once, under the providers. */
export function OrganizationInstalledApp(): null {
  const methods = useSignInMethods().data;
  const { title, touchIcon } = installedApp({
    organization: methods?.organization,
    logoUrl: methods?.logoUrl,
  });
  useEffect(() => applyInstalledApp(document, { title, touchIcon }), [title, touchIcon]);
  return null;
}
