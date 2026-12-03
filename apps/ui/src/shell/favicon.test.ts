import { describe, expect, it } from "vitest";
import { applyTabIcon, tabIcon } from "./favicon";

describe("the tab icon", () => {
  it("is the logo only when the organization has one and it has loaded", () => {
    expect(tabIcon({ logoUrl: "/api/sign-in/logo?v=3", loaded: true })).toEqual({
      kind: "logo",
      href: "/api/sign-in/logo?v=3",
    });
    expect(tabIcon({ logoUrl: "/api/sign-in/logo?v=3", loaded: false })).toEqual({ kind: "default" });
    expect(tabIcon({ logoUrl: null, loaded: true })).toEqual({ kind: "default" });
    expect(tabIcon({ logoUrl: undefined, loaded: false })).toEqual({ kind: "default" });
  });

  it("swaps the page's icon links for the logo and puts them back", () => {
    document.head.innerHTML =
      '<link rel="icon" href="/brand/brand-icon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">';
    const undo = applyTabIcon(document, { kind: "logo", href: "/api/sign-in/logo?v=3" });
    const icons = document.head.querySelectorAll('link[rel="icon"]');
    expect(icons).toHaveLength(1);
    expect(icons[0]).toHaveAttribute("href", "/api/sign-in/logo?v=3");
    // The apple-touch icon is not the logo's to change.
    expect(document.head.querySelector('link[rel="apple-touch-icon"]')).not.toBeNull();
    undo();
    const back = document.head.querySelectorAll('link[rel="icon"]');
    expect(back).toHaveLength(1);
    expect(back[0]).toHaveAttribute("href", "/brand/brand-icon-32.png");
  });

  it("changes nothing for the default", () => {
    document.head.innerHTML = '<link rel="icon" href="/brand/brand-icon-32.png">';
    applyTabIcon(document, { kind: "default" })();
    expect(document.head.querySelector('link[rel="icon"]')).toHaveAttribute(
      "href",
      "/brand/brand-icon-32.png",
    );
  });
});
