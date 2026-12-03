// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { catchLinks } from "./links.js";
import { externalUrl } from "./protocol.js";

describe("externalUrl", () => {
  it("takes https and http addresses only", () => {
    expect(externalUrl("https://docs.example.org/a?b=1")).toBe("https://docs.example.org/a?b=1");
    expect(externalUrl("http://wiki.example.org")).toBe("http://wiki.example.org/");
    for (const bad of [
      "javascript:alert(1)",
      " javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "blob:https://docs.example.org/1",
      "mailto:sam@example.org",
      "/relative",
      "",
      42,
      `https://docs.example.org/${"a".repeat(3000)}`,
    ]) {
      expect(externalUrl(bad)).toBeNull();
    }
  });
});

describe("catchLinks", () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    document.body.innerHTML = "";
  });

  function page(html: string) {
    document.body.innerHTML = html;
    const open = vi.fn().mockResolvedValue(undefined);
    const warn = vi.fn();
    stop = catchLinks(document, open, warn);
    return { open, warn };
  }

  function click(selector: string, init: MouseEventInit = {}, type = "click") {
    const el = document.querySelector(selector) as Element;
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(e);
    return e;
  }

  it("sends a new-tab link to the host instead of the sandboxed frame", () => {
    const { open } = page(
      '<a id="a" href="https://docs.example.org/guide" target="_blank"><span>Guide</span></a>',
    );
    const e = click("#a span");
    expect(e.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://docs.example.org/guide");
  });

  it("sends a link to another site too, so it never replaces the app", () => {
    const { open } = page('<a id="a" href="http://wiki.example.org/">Wiki</a>');
    expect(click("#a").defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("http://wiki.example.org/");
  });

  it("treats a middle click or a modifier as a new tab", () => {
    const { open } = page('<a id="a" href="https://docs.example.org/">Docs</a>');
    click("#a", { button: 1 }, "auxclick");
    click("#a", { ctrlKey: true });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("stops unsafe new-tab links and says why", () => {
    const { open, warn } = page(
      '<a id="js" href="javascript:alert(1)" target="_blank">x</a><a id="file" href="file:///etc/passwd" target="_blank">y</a>',
    );
    expect(click("#js").defaultPrevented).toBe(true);
    expect(click("#file").defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toMatch(/https and http links only/);
  });

  it("leaves the app's own links and cancelled clicks alone", () => {
    const { open } = page(
      '<a id="hash" href="#section">In page</a><a id="mine" href="https://docs.example.org/" target="_blank">Mine</a><button id="b">Not a link</button>',
    );
    document.getElementById("mine")?.addEventListener("click", (e) => e.preventDefault());
    expect(click("#hash").defaultPrevented).toBe(false);
    click("#mine");
    click("#b");
    expect(open).not.toHaveBeenCalled();
  });

  it("reports a refusal from the host", async () => {
    const { open, warn } = page('<a id="a" href="https://docs.example.org/" target="_blank">Docs</a>');
    open.mockRejectedValueOnce(new Error("Links open only when the person clicks them."));
    click("#a");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringMatching(/clicks them/)));
  });
});
