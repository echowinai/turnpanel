import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

// Execute the shipped splash script with its native bridge and DOM boundaries replaced.
const html = readFileSync(new URL("../apps/desktop/ui/index.html", import.meta.url), "utf8");
const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));

async function splash(overrides: Record<string, unknown> = {}) {
  const state = {
    hasBundledServer: true,
    childRunning: false,
    localServer: "down",
    startup: { error: "The server exited (exit code: 23)." },
    ...overrides,
  };
  const elements = new Map<string, { textContent: string; hidden: boolean; onclick?: () => Promise<void> }>();
  const element = (id: string) => {
    const existing = elements.get(id);
    if (existing) return existing;
    const made = { textContent: "", hidden: false };
    elements.set(id, made);
    return made;
  };
  const invoke = vi.fn(async (command: string) => {
    if (command === "shell_state") return state;
    if (command === "startup_diagnostics") return "version: test; exit: 23";
    if (command === "start_fresh") return "C:\\Users\\me\\.turnpanel-unreadable-1";
  });
  const clipboard = vi.fn();
  const timers: (() => Promise<void>)[] = [];
  runInNewContext(script, {
    window: { __TAURI__: { core: { invoke } } },
    document: { getElementById: element },
    navigator: { clipboard: { writeText: clipboard } },
    setTimeout: (callback: () => Promise<void>) => timers.push(callback),
  });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("shell_state"));
  await Promise.resolve();
  return { element, invoke, clipboard, timers, state };
}

it("shows an exit reason immediately and keeps recovery actions available", async () => {
  const page = await splash();
  expect(page.element("msg").textContent).toContain("exit code: 23");
  expect(page.element("spinner").hidden).toBe(true);
  expect(page.element("recovery").hidden).toBe(false);
  await page.element("logs").onclick?.();
  expect(page.invoke).toHaveBeenCalledWith("open_startup_logs");
  await page.element("diagnostics").onclick?.();
  expect(page.clipboard).toHaveBeenCalledWith("version: test; exit: 23");
  await page.element("restart").onclick?.();
  expect(page.invoke).toHaveBeenCalledWith("restart_local_server");
  expect(page.element("spinner").hidden).toBe(false);
  expect(page.element("fresh").hidden).toBe(true);
});

it("starts fresh only for an unreadable organization, after a second click", async () => {
  const page = await splash({
    startup: {
      error:
        "Could not prepare server storage (exit code: 1): None of the configured keys decrypts the organization in C:\\Users\\me\\.turnpanel.",
    },
  });
  expect(page.element("fresh").hidden).toBe(false);
  await page.element("fresh").onclick?.();
  expect(page.invoke).not.toHaveBeenCalledWith("start_fresh");
  expect(page.element("msg").textContent).toContain("Click again to confirm");
  await page.element("fresh").onclick?.();
  expect(page.invoke).toHaveBeenCalledWith("start_fresh");
  expect(page.element("msg").textContent).toContain(".turnpanel-unreadable-1");
  expect(page.element("spinner").hidden).toBe(false);
});

it("shows the active startup phase for a live server", async () => {
  const page = await splash({
    childRunning: true,
    startup: {},
    startupActivity: "Opening organization (2/3)",
  });
  expect(page.element("status").textContent).toContain("Opening organization (2/3)");
  expect(page.element("spinner").hidden).toBe(false);
});

it("opens the organization once the owned server answers", async () => {
  const page = await splash({ localServerUp: true });
  expect(page.invoke).toHaveBeenCalledWith("open_workspace", {});
});

it("keeps a port collision distinct from a server exit", async () => {
  const page = await splash({
    localServer: "other",
    localUrl: "http://127.0.0.1:7337",
    localServerHolder: "process 123",
  });
  expect(page.element("title").textContent).toContain("in the way");
  expect(page.element("msg").textContent).toBe("It is process 123");
  expect(page.invoke).not.toHaveBeenCalledWith("open_workspace", {});
});
