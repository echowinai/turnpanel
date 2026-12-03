import { describe, expect, it } from "vitest";
import { clientKind, sameClient } from "./user-agent.js";

const chromeMac = (v: string) =>
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;

describe("session client binding", () => {
  it("survives a browser update", () => {
    expect(sameClient(chromeMac("140.0.0.0"), chromeMac("141.0.0.0"))).toBe(true);
  });

  it("survives a browser presenting itself as a phone, as a device view or 'request desktop site' does", () => {
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const pixel =
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
    expect(clientKind(iphone)).toBe("safari:ios");
    expect(sameClient(chromeMac("140.0.0.0"), iphone)).toBe(true);
    expect(sameClient(chromeMac("140.0.0.0"), pixel)).toBe(true);
  });

  it("refuses a browser's session from a script or the CLI, and the other way round", () => {
    const firefoxLinux = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
    expect(clientKind(firefoxLinux)).toBe("firefox:linux");
    expect(sameClient(firefoxLinux, "curl/8.9.1")).toBe(false);
    expect(sameClient("turnpanel-cli/0.1.0", chromeMac("140.0.0.0"))).toBe(false);
    expect(sameClient("turnpanel-cli/0.1.0", "curl/8.9.1")).toBe(false);
  });

  it("binds non-browser clients by product name", () => {
    expect(clientKind("turnpanel-cli/0.1.0")).toBe("turnpanel-cli:other");
    expect(sameClient("turnpanel-cli/0.1.0", "turnpanel-cli/0.2.0")).toBe(true);
  });
});
