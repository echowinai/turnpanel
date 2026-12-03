import { describe, expect, it } from "vitest";
import { applyInstalledApp, installedApp } from "./installed-app";

describe("the installed app's name and icon on iOS", () => {
  it("is the organization's name, else TurnPanel", () => {
    expect(installedApp({ organization: "Northwind Studio", logoUrl: null }).title).toBe("Northwind Studio");
    expect(installedApp({ organization: "  ", logoUrl: null }).title).toBe("TurnPanel");
    expect(installedApp({ organization: null, logoUrl: null }).title).toBe("TurnPanel");
    expect(installedApp({ organization: undefined, logoUrl: undefined }).title).toBe("TurnPanel");
  });

  it("asks for the apple-touch icon again whenever the logo changes", () => {
    expect(installedApp({ organization: null, logoUrl: null }).touchIcon).toBe("/apple-touch-icon.png");
    expect(installedApp({ organization: null, logoUrl: "/api/sign-in/logo?v=17" }).touchIcon).toBe(
      "/apple-touch-icon.png?v=17",
    );
  });

  it("sets the title meta and the icon link in the page", () => {
    document.head.innerHTML =
      '<meta name="apple-mobile-web-app-title" content="TurnPanel"><link rel="apple-touch-icon" href="/apple-touch-icon.png">';
    applyInstalledApp(document, { title: "Northwind Studio", touchIcon: "/apple-touch-icon.png?v=17" });
    expect(document.head.querySelectorAll('meta[name="apple-mobile-web-app-title"]')).toHaveLength(1);
    expect(document.head.querySelector('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
      "content",
      "Northwind Studio",
    );
    expect(document.head.querySelectorAll('link[rel="apple-touch-icon"]')).toHaveLength(1);
    expect(document.head.querySelector('link[rel="apple-touch-icon"]')).toHaveAttribute(
      "href",
      "/apple-touch-icon.png?v=17",
    );
  });

  it("adds them when the page has none", () => {
    document.head.innerHTML = "";
    applyInstalledApp(document, { title: "TurnPanel", touchIcon: "/apple-touch-icon.png" });
    expect(document.head.querySelector('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
      "content",
      "TurnPanel",
    );
    expect(document.head.querySelector('link[rel="apple-touch-icon"]')).toHaveAttribute(
      "href",
      "/apple-touch-icon.png",
    );
  });
});
