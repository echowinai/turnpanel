import { useEffect, useState } from "react";
import { useSignInMethods } from "../auth/turnpanel";

/**
 * The browser tab's icon (screens.md section 7, "Tab icon"). The one place that decides it: a more specific icon
 * would win over the organization's logo, which wins over TurnPanel's mark from index.html. Nothing more specific
 * exists yet, so today the choice is the logo when it has loaded, else the mark.
 */
export type TabIcon = { kind: "logo"; href: string } | { kind: "default" };

export function tabIcon(input: { logoUrl: string | null | undefined; loaded: boolean }): TabIcon {
  return input.logoUrl && input.loaded ? { kind: "logo", href: input.logoUrl } : { kind: "default" };
}

const LOGO_ATTR = "data-organization-logo";

/** Swaps the page's icon links for the logo, and puts them back when the logo goes away. Returns the undo. */
export function applyTabIcon(doc: Document, icon: TabIcon): () => void {
  if (icon.kind === "default") return () => {};
  const head = doc.head;
  const originals = Array.from(head.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'));
  for (const link of originals) link.remove();
  const logo = doc.createElement("link");
  logo.rel = "icon";
  logo.href = icon.href;
  logo.setAttribute(LOGO_ATTR, "");
  head.append(logo);
  return () => {
    logo.remove();
    for (const link of originals) head.append(link);
  };
}

/**
 * Keeps the tab icon on the organization's logo. The logo is loaded first, so a picture that fails to load never
 * replaces the mark with a blank icon. Renders nothing; mounted once, under the providers.
 */
export function OrganizationTabIcon(): null {
  const logoUrl = useSignInMethods().data?.logoUrl ?? null;
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (!logoUrl) {
      setLoaded(null);
      return;
    }
    let live = true;
    const probe = new Image();
    probe.onload = () => live && setLoaded(logoUrl);
    probe.onerror = () => live && setLoaded(null);
    probe.src = logoUrl;
    return () => {
      live = false;
    };
  }, [logoUrl]);
  const icon = tabIcon({ logoUrl, loaded: loaded === logoUrl });
  const href = icon.kind === "logo" ? icon.href : null;
  useEffect(() => applyTabIcon(document, href ? { kind: "logo", href } : { kind: "default" }), [href]);
  return null;
}
