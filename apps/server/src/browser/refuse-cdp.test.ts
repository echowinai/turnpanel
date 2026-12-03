import { describe, expect, it } from "vitest";
import { refuseCdp } from "./service.js";

describe("refuseCdp", () => {
  it("allows ordinary debugging commands", () => {
    expect(() => refuseCdp("DOM.getDocument", {})).not.toThrow();
    expect(() => refuseCdp("Page.navigate", { url: "https://example.org/" })).not.toThrow();
    expect(() => refuseCdp("Runtime.evaluate", { expression: "document.title" })).not.toThrow();
  });
  it("refuses saved data, credentials and whole domains that reach them", () => {
    for (const m of [
      "Network.getCookies",
      "Network.getAllCookies",
      "Storage.getCookies",
      "IndexedDB.requestData",
      "DOMStorage.getDOMStorageItems",
      "Browser.setDownloadBehavior",
      "Target.createTarget",
      "Fetch.enable",
      "Network.getResponseBody",
    ]) {
      expect(() => refuseCdp(m, {}), m).toThrow(/not available/);
    }
  });
  it("limits navigation to http and https", () => {
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "chrome://settings",
      "not a url",
    ]) {
      expect(() => refuseCdp("Page.navigate", { url }), url).toThrow(/http and https/);
    }
  });
  it("refuses scripts that name cookies or storage", () => {
    expect(() => refuseCdp("Runtime.evaluate", { expression: "document.cookie" })).toThrow();
    expect(() =>
      refuseCdp("Runtime.callFunctionOn", { functionDeclaration: "() => localStorage.getItem('t')" }),
    ).toThrow();
  });
});
