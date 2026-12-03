import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { HostChromiumBackend, type HostChromiumOptions } from "../browser/backend.js";
import { CdpClient } from "../browser/cdp.js";
import { mkdirShared, shareInSpace } from "../spaces/shared-files.js";
import { type AppDatabase, AppDatabases, readMigrations } from "./app-database.js";
import type { LintFinding } from "./lint.js";
import { grantAllows } from "./manifest.js";
import type { AppRenderer, AppRenderInput, AppRenderResult } from "./service.js";

/** The page the app is served as, so it has a real origin to be held to its policy. Nothing is fetched from it. */
const APP_URL = "https://app.turnpanel.test/";
const RENDER_TIMEOUT_MS = 90_000;
const PAGE_HEIGHT = 800;
const SCREENSHOT_MAX_HEIGHT = 3000;
const PERSON = "Sam Rivera";

/**
 * Stands in for the host page while an app is tested: answers the app's hello with the context and a private
 * channel, and hands every call to the server through a DevTools binding. The page is top level here, so its
 * own window is the "parent" the SDK talks to.
 */
function stubScript(context: unknown): string {
  return `(() => {
  if (window.__tpStub) return;
  window.__tpStub = true;
  const context = ${JSON.stringify(context)};
  let port = null;
  addEventListener("message", (e) => {
    const d = e.data;
    if (!d || d.type !== "tp:hello" || port) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (m) => {
      const msg = m.data;
      if (msg && (msg.type === "call" || msg.type === "host")) window.__tpHost(JSON.stringify(msg));
    };
    window.postMessage({ type: "tp:init", version: 1, context }, "*", [channel.port2]);
  }, true);
  window.__tpReply = (json) => { if (port) port.postMessage(JSON.parse(json)); };
})();`;
}

/** Runs in the rendered page and returns the findings that need a layout (apps.md section 4). */
const DOM_LINT = `(() => {
  const out = [];
  const seen = new Set();
  const add = (rule, blocking, message) => {
    const key = rule + message;
    if (seen.has(key) || out.filter((f) => f.rule === rule).length >= 5) return;
    seen.add(key);
    out.push({ rule, blocking, message });
  };
  const name = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    else if (typeof el.className === "string" && el.className.trim()) s += "." + el.className.trim().split(/\\s+/)[0];
    const t = (el.textContent || "").trim().slice(0, 24);
    return t ? s + ' "' + t + '"' : s;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  };
  const rgba = (c) => {
    const m = /^rgba?\\(([^)]+)\\)$/.exec(c) || /^color\\(srgb ([^)]+)\\)$/.exec(c);
    if (!m) return null;
    const p = m[1].replace("/", " ").split(/[ ,]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some(Number.isNaN)) return null;
    const scale = c.startsWith("color(") ? 255 : 1;
    return { r: p[0] * scale, g: p[1] * scale, b: p[2] * scale, a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const background = (el) => {
    let base = { r: 255, g: 255, b: 255, a: 1 };
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage !== "none" || Number(cs.opacity) < 1) return null;
      const c = rgba(cs.backgroundColor);
      if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && !c) return null;
      if (c && c.a > 0) { layers.push(c); if (c.a === 1) break; }
    }
    for (const c of layers.reverse()) {
      base = { r: c.r * c.a + base.r * (1 - c.a), g: c.g * c.a + base.g * (1 - c.a), b: c.b * c.a + base.b * (1 - c.a), a: 1 };
    }
    return base;
  };
  const doc = document.documentElement;
  const wide = innerWidth;
  if (doc.scrollWidth > wide + 1) {
    add("horizontal-overflow", true, "The page scrolls sideways at " + wide + "px (content is " + doc.scrollWidth + "px wide). Make it fit the width.");
  }
  const root = document.getElementById("root");
  if (root && !(root.innerText || "").trim() && !root.querySelector("img,svg,canvas,input,button")) {
    add("empty-page", false, "The app rendered nothing a person can see.");
  }
  const touch = innerWidth <= 500;
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const tag = el.tagName;
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (hasText) {
      const size = parseFloat(cs.fontSize);
      if (size < 12) add("small-text", true, name(el) + " is " + size + "px text. Text is at least 12px.");
      const fg = rgba(cs.color);
      const bg = background(el);
      if (fg && bg && fg.a === 1) {
        const a = lum(fg), b = lum(bg);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5)) add("low-contrast", true, name(el) + " has a contrast of " + ratio.toFixed(1) + ":1 (needs " + (large ? 3 : 4.5) + ":1). Use the ink tokens from the build-apps skill.");
      }
    }
    const control = tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "A" || (tag === "INPUT" && el.type !== "hidden");
    if (control) {
      const label = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.getAttribute("title") || (el.labels && el.labels.length) || (el.textContent || "").trim() || (tag === "INPUT" && (el.getAttribute("placeholder") || ["button","submit","reset"].includes(el.type) && el.value)) || el.querySelector("img[alt]:not([alt=''])");
      if (!label) add("unnamed-control", true, name(el) + " has no accessible name. Give it a label.");
      if (touch && cs.display !== "inline" && !(tag === "INPUT" && ["checkbox", "radio"].includes(el.type))) {
        const r = el.getBoundingClientRect();
        if (r.height < 44 || r.width < 44) add("touch-target", true, name(el) + " is " + Math.round(r.width) + "x" + Math.round(r.height) + "px. Touch targets are at least 44px.");
      }
    }
    if (tag === "IMG" && !el.hasAttribute("alt")) add("image-alt", true, name(el) + " is an image without alt text.");
  }
  return out;
})()`;

/**
 * Headless Chromium has no way to report a coarse pointer, so on a phone width the rules the stylesheet keeps for
 * one (44px targets) are applied as if it did. Runs before the steps and the screenshot.
 */
const COARSE_POINTER = `(() => {
  const walk = (container) => {
    const inner = [];
    for (const rule of [...container.cssRules]) {
      if (rule instanceof CSSMediaRule && /pointer:\\s*coarse/.test(rule.conditionText)) inner.push(...[...rule.cssRules].map((r) => r.cssText));
      else if (rule.cssRules) walk(rule);
    }
    for (const text of inner) {
      try { container.insertRule(text, container.cssRules.length); } catch {}
    }
  };
  for (const sheet of document.styleSheets) walk(sheet);
})()`;

interface Step {
  action: "click" | "type" | "wait";
  selector?: string;
  text?: string;
  ms?: number;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface ChromiumRendererOptions {
  /** Chrome for Testing, Chromium or Chrome: Computer's browser (HostChromium), or a path. */
  executable: HostChromiumOptions["executable"];
  /** Where the scratch profile and database live while a test runs; defaults to the OS temp folder. */
  scratchDir?: string;
}

/**
 * Renders an app in headless Chromium the way a person meets it (apps.md section 4): the built page under its real
 * policy, a stub host answering the bridge with a scratch database made from the app's own migrations, then the
 * scripted steps, a screenshot and the layout lint for each theme and width. One browser per test, closed after.
 */
export class ChromiumAppRenderer implements AppRenderer {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ChromiumRendererOptions) {}

  render(input: AppRenderInput): Promise<AppRenderResult> {
    // One at a time: each test starts a browser, and a burst of them would starve the machine.
    const run = this.queue.then(() => this.renderNow(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async renderNow(input: AppRenderInput): Promise<AppRenderResult> {
    const scratch = mkdtempSync(join(this.options.scratchDir ?? tmpdir(), "tp-app-test-"));
    const backend = new HostChromiumBackend({
      executable: this.options.executable,
      userDataDir: join(scratch, "profile"),
      downloadRoot: join(scratch, "downloads"),
    });
    // A write tells the open page, as the real host does, so lists that follow db.changed update.
    const changed: { notify: (topic: string, data: unknown) => void } = { notify: () => undefined };
    const databases = new AppDatabases(() => join(scratch, "db"), {
      onChange: (_s, _a, tables) => changed.notify("db.changed", { tables }),
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      mkdirSync(join(scratch, "db"), { recursive: true });
      const db = databases.get("spc_test", input.appId);
      await db.migrate(readMigrations(input.projectDir));
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ApiError("unavailable", "The test took longer than 90 seconds and was stopped.")),
          RENDER_TIMEOUT_MS,
        );
      });
      return await Promise.race([this.drive(input, backend, db, changed), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      await backend.stop().catch(() => undefined);
      await databases.closeAll().catch(() => undefined);
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private async drive(
    input: AppRenderInput,
    backend: HostChromiumBackend,
    db: AppDatabase,
    changed: { notify: (topic: string, data: unknown) => void },
  ): Promise<AppRenderResult> {
    const { transport } = await backend.start();
    const cdp = new CdpClient(transport, 20_000);
    try {
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
        cdp.send<T>(method, params, sessionId);

      const consoleLines = new Set<string>();
      const errors = new Set<string>();
      const lint: LintFinding[] = [];
      const memory = new Map<string, unknown>();
      const note = (set: Set<string>, text: string) => {
        if (set.size < 100) set.add(text.length > 600 ? `${text.slice(0, 600)}...` : text);
      };

      // Everything the app does not get from this process is refused, as the real page's policy would.
      cdp.on("Fetch.requestPaused", (p, sid) => {
        if (sid !== sessionId) return;
        const requestId = p.requestId as string;
        const url = (p.request as { url: string }).url;
        if (url === APP_URL) {
          void send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: Object.entries(input.headers).map(([name, value]) => ({ name, value })),
            body: Buffer.from(input.html).toString("base64"),
          }).catch(() => undefined);
        } else {
          note(
            errors,
            `The app asked for ${url.slice(0, 200)}. Apps run offline: nothing loads from the network.`,
          );
          void send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(
            () => undefined,
          );
        }
      });
      cdp.on("Runtime.consoleAPICalled", (p, sid) => {
        if (sid !== sessionId) return;
        const type = p.type as string;
        const text = (p.args as { value?: unknown; description?: string; unserializableValue?: string }[])
          .map((a) =>
            typeof a.value === "string"
              ? a.value
              : (a.description ?? a.unserializableValue ?? JSON.stringify(a.value)),
          )
          .join(" ");
        const level = type === "warning" ? "warn" : type;
        if (["log", "info", "warn", "error", "debug"].includes(level))
          note(consoleLines, `[${level}] ${text}`);
      });
      cdp.on("Runtime.exceptionThrown", (p, sid) => {
        if (sid !== sessionId) return;
        const d = p.exceptionDetails as {
          text: string;
          lineNumber?: number;
          exception?: { description?: string };
        };
        note(errors, `Uncaught: ${(d.exception?.description ?? d.text).split("\n").slice(0, 3).join(" | ")}`);
      });
      cdp.on("Log.entryAdded", (p, sid) => {
        if (sid !== sessionId) return;
        const e = p.entry as { level: string; source: string; text: string; url?: string };
        if (!["security", "network", "violation", "intervention", "deprecation"].includes(e.source)) return;
        if (e.text.startsWith("Failed to load resource") && e.url === undefined) return;
        if (/Blocked form submission|form-action/.test(e.text)) {
          note(
            errors,
            "A form tried to send itself somewhere, which an app's page never allows. Call event.preventDefault() in its onSubmit and do the work there.",
          );
        } else if (e.level === "error") note(errors, `${e.text}${e.url ? ` (${e.url.slice(0, 120)})` : ""}`);
        else if (e.level === "warning") note(consoleLines, `[warn] ${e.text}`);
      });

      changed.notify = (topic, data) => {
        void send("Runtime.evaluate", {
          expression: `window.__tpReply(${JSON.stringify(JSON.stringify({ type: "event", topic, data }))})`,
        }).catch(() => undefined);
      };
      cdp.on("Runtime.bindingCalled", (p, sid) => {
        if (sid !== sessionId || p.name !== "__tpHost") return;
        void (async () => {
          const message = JSON.parse(p.payload as string) as {
            type: "call" | "host";
            id: number;
            tool?: string;
            args?: unknown;
          };
          let reply: unknown;
          if (message.type === "host") {
            // A test starts no jobs, so a job the page asks about is one it can't open or show.
            const method = (message as { method?: string }).method;
            const jobId = (message.args as { jobId?: unknown } | undefined)?.jobId;
            const value =
              method === "job.check" || method === "job.open" || method === "job.embed"
                ? { jobId: typeof jobId === "string" ? jobId : "", state: "missing" }
                : null;
            reply = { type: "response", id: message.id, ok: true, value };
          } else {
            try {
              const value = await this.answer(
                input,
                db,
                memory,
                message.tool ?? "",
                message.args,
                consoleLines,
              );
              reply = { type: "response", id: message.id, ok: true, value: value ?? null };
            } catch (error) {
              const e = ApiError.from(error);
              note(errors, `Call to ${message.tool} failed (${e.code}): ${e.message}`);
              reply = {
                type: "response",
                id: message.id,
                ok: false,
                error: { code: e.code, message: e.message },
              };
            }
          }
          await send("Runtime.evaluate", {
            expression: `window.__tpReply(${JSON.stringify(JSON.stringify(reply))})`,
          }).catch(() => undefined);
        })();
      });

      await send("Page.enable");
      await send("Runtime.enable");
      await send("Log.enable");
      await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      await send("Runtime.addBinding", { name: "__tpHost" });

      const screenshots: AppRenderResult["screenshots"] = [];
      rmSync(input.outDir, { recursive: true, force: true });
      // The screenshots land in the app's folder in the space, so they open to the sandbox like the rest of it.
      mkdirShared(input.outDir, dirname(input.outDir));
      const found = new Set<string>();

      for (const theme of input.themes) {
        for (const width of input.widths) {
          const context = {
            appId: input.appId,
            theme,
            mount: "page",
            viewId: null,
            props: {},
            person: { displayName: PERSON },
            sdkVersion: "1",
          };
          const added = await send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
            source: stubScript(context),
          });
          await send("Emulation.setDeviceMetricsOverride", {
            width,
            height: PAGE_HEIGHT,
            deviceScaleFactor: 1,
            // Not `mobile`: that lets the page widen its viewport to fit overflowing content and hides the overflow.
            mobile: false,
          });
          await send("Emulation.setEmitTouchEventsForMouse", {
            enabled: width < 500,
            configuration: "mobile",
          });
          await send("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: theme }],
          });
          const loaded = cdp.waitFor("Page.loadEventFired", { sessionId, timeoutMs: 15_000 });
          await send("Page.navigate", { url: APP_URL });
          await loaded.catch(() => note(errors, "The page did not finish loading in 15 seconds."));
          await this.settle(send);
          if (width < 500)
            await send("Runtime.evaluate", { expression: COARSE_POINTER }).catch(() => undefined);

          const steps = (input.steps as Step[]).slice(0, 30);
          for (const [i, step] of steps.entries()) {
            const problem = await this.runStep(send, step).catch(errorText);
            if (problem)
              note(
                errors,
                `Step ${i + 1} (${step.action}${step.selector ? ` ${step.selector}` : ""}): ${problem}`,
              );
          }

          const found1 = await send<{
            result: { value?: { rule: string; blocking: boolean; message: string }[] };
          }>("Runtime.evaluate", { expression: DOM_LINT, returnByValue: true }).catch(() => undefined);
          for (const f of found1?.result.value ?? []) {
            const message = `At ${width}px (${theme}): ${f.message}`;
            const key = `${f.rule}|${f.message}`;
            if (!found.has(key)) {
              found.add(key);
              lint.push({ rule: f.rule, blocking: f.blocking, message });
            }
          }

          const metrics = await send<{ cssContentSize?: { height: number } }>("Page.getLayoutMetrics");
          const height = Math.max(
            PAGE_HEIGHT,
            Math.min(SCREENSHOT_MAX_HEIGHT, Math.ceil(metrics.cssContentSize?.height ?? PAGE_HEIGHT)),
          );
          const shot = await send<{ data: string }>("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width, height, scale: 1 },
          });
          const file = `${theme}-${width}.png`;
          writeFileSync(join(input.outDir, file), Buffer.from(shot.data, "base64"));
          shareInSpace(join(input.outDir, file));
          screenshots.push({ theme, width, path: `${input.agentDir}/${file}` });
          await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier }).catch(
            () => undefined,
          );
        }
      }
      return { screenshots, console: [...consoleLines], errors: [...errors], lint };
    } finally {
      cdp.close();
    }
  }

  /** Waits for the app to put something on the page, then a moment for it to settle. */
  private async settle(send: (m: string, p?: Record<string, unknown>) => Promise<unknown>): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const r = (await send("Runtime.evaluate", {
        expression:
          "document.getElementById('root') ? document.getElementById('root').childElementCount : -1",
        returnByValue: true,
      }).catch(() => undefined)) as { result?: { value?: number } } | undefined;
      if ((r?.result?.value ?? 0) !== 0) break;
      await sleep(100);
    }
    await sleep(250);
  }

  /** One scripted step. Returns what went wrong, or undefined. */
  private async runStep(
    send: (m: string, p?: Record<string, unknown>) => Promise<unknown>,
    step: Step,
  ): Promise<string | undefined> {
    const evaluate = async <T>(expression: string): Promise<T> => {
      const r = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
        result: { value?: T };
        exceptionDetails?: { exception?: { description?: string }; text: string };
      };
      if (r.exceptionDetails)
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value as T;
    };
    const find = (selector: string, timeoutMs: number) =>
      evaluate<boolean>(`(async () => {
        const end = Date.now() + ${timeoutMs};
        while (Date.now() < end) { if (document.querySelector(${JSON.stringify(selector)})) return true; await new Promise((r) => setTimeout(r, 50)); }
        return !!document.querySelector(${JSON.stringify(selector)});
      })()`);

    if (step.action === "wait") {
      if (step.selector) {
        return (await find(step.selector, step.ms ?? 5000)) ? undefined : "it never appeared.";
      }
      await sleep(Math.min(step.ms ?? 500, 5000));
      return undefined;
    }
    if (!step.selector) return "needs a selector.";
    if (!(await find(step.selector, 2000))) return "no element matches.";
    const selector = JSON.stringify(step.selector);
    if (step.action === "click") {
      const hidden = await evaluate<boolean>(`(() => {
        const el = document.querySelector(${selector});
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return true;
        el.click();
        return false;
      })()`);
      if (hidden) return "the element has no size on the page (hidden?).";
    } else {
      if (step.text === undefined) return "type needs text.";
      await evaluate(`(() => {
        const el = document.querySelector(${selector});
        el.scrollIntoView({ block: "center" });
        el.focus();
        if (typeof el.select === "function") el.select();
      })()`);
      await send("Input.insertText", { text: step.text });
    }
    await sleep(250);
    return undefined;
  }

  /** The tools a running app may call, answered from the scratch database. Anything else says it can't run here. */
  private async answer(
    input: AppRenderInput,
    db: AppDatabase,
    memory: Map<string, unknown>,
    tool: string,
    args: unknown,
    consoleLines: Set<string>,
  ): Promise<unknown> {
    const grant = grantAllows(input.capabilities, tool, args);
    if (!grant.allowed) throw new ApiError("forbidden", grant.message ?? `This app didn't declare ${tool}.`);
    const a = (args ?? {}) as {
      sql?: string;
      params?: never;
      statements?: { sql: string; params?: never }[];
      scope?: string;
      key?: string;
      prefix?: string;
      limit?: number;
      value?: unknown;
    };
    const scope = a.scope ?? "app";
    const slot = (key: string) => `${scope}\u0000${key}`;
    switch (tool) {
      case "db.query":
        return db.query(a.sql ?? "", a.params);
      case "db.exec":
        return db.exec(a.sql ?? "", a.params);
      case "db.batch":
        return {
          results: await db.batch((a.statements ?? []).map((s) => ({ sql: s.sql, params: s.params }))),
        };
      case "storage.get": {
        if (scope === "app") return db.kvGet(a.key ?? "");
        const has = memory.has(slot(a.key ?? ""));
        return has
          ? { found: true, value: memory.get(slot(a.key ?? "")), version: 1 }
          : { found: false, version: null };
      }
      case "storage.set":
        if (scope === "app") return { version: await db.kvSet(a.key ?? "", a.value) };
        memory.set(slot(a.key ?? ""), a.value);
        return { version: 1 };
      case "storage.delete":
        if (scope === "app") return { removed: await db.kvDelete(a.key ?? "") };
        return { removed: memory.delete(slot(a.key ?? "")) };
      case "storage.list": {
        if (scope === "app") return { keys: await db.kvList(a.prefix ?? "", a.limit ?? 100) };
        const start = `${scope}\u0000${a.prefix ?? ""}`;
        const keys = [...memory.keys()]
          .filter((k) => k.startsWith(start))
          .map((k) => k.slice(scope.length + 1));
        return { keys: keys.sort().slice(0, a.limit ?? 100) };
      }
      case "people.myProfile":
        // The fictional person has no photo, so a test shows the app's fallback.
        return { id: "usr_test_person", name: PERSON, image: null };
      case "people.inSpace":
        // A small fictional space, without photos, so a test shows the app's list and its fallbacks.
        return {
          items: [
            { id: "usr_test_person", name: PERSON, image: null },
            { id: "usr_test_priya", name: "Priya Shah", image: null },
            { id: "usr_test_lee", name: "Lee Okafor", image: null },
          ],
        };
      default:
        if (/^apps\.app_[0-9a-z]{26}\./.test(tool)) {
          consoleLines.add(`[test] ${tool} is the app's own tool; apps.test doesn't run its program.`);
          throw new ApiError(
            "unavailable",
            "The app's own tools run a program that works on the app's real data, so apps.test doesn't run them. Handle the error so the page still works, then install the app and call the tool directly (apps_<appId>_<name>) to test it.",
          );
        }
        consoleLines.add(
          `[test] ${tool} isn't run by apps.test; the real host answers it once the app is installed.`,
        );
        throw new ApiError(
          "unavailable",
          `${tool} isn't available while testing. Handle the error so the page still works.`,
        );
    }
  }
}
