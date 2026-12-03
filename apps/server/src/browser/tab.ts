import { ApiError } from "@turnpanel/api";
import {
  BROWSER_DESKTOP_VIEWPORT,
  BROWSER_MOBILE_VIEWPORT,
  type PageState,
} from "@turnpanel/api/tools/browser";
import type { CdpClient } from "./cdp.js";
import { CdpError } from "./cdp.js";
import { type KeySpec, keyEvent, parseChord } from "./keys.js";
import { PAGE_PICKERS } from "./pickers.js";
import { type AxNode, RefTable, renderSnapshot } from "./snapshot.js";
import {
  callExpression,
  listExpression,
  type PageToolList,
  type PageToolOutcome,
  WEBMCP_SHIM,
} from "./webmcp.js";

export type Device = "mobile" | "desktop";

export interface DialogInfo {
  kind: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
}

export interface CdpEventRecord {
  method: string;
  params: unknown;
}

const MAX_EVENTS = 200;

export interface TabTiming {
  /** How long to wait after an action for a navigation to begin. */
  settleMs: number;
  /** A page that is still loading after this long answers `timeout` (browser.md section 6). */
  toolTimeoutMs: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function gone(what: string): ApiError {
  return new ApiError(
    "not_found",
    `${what} is no longer on the page. Take a new snapshot with browser.snapshot and use the numbers from it.`,
  );
}

/** Mobile emulation presents as Android Chrome (browser.md section 4). */
/**
 * The desktop view's user agent: Chrome on a desktop, named outright. An empty override doesn't always undo the mobile
 * one, so a page could keep getting its phone layout after the switch.
 */
export function desktopUserAgent(chromeVersion: string): string {
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

export function mobileUserAgent(chromeVersion: string): string {
  return `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Mobile Safari/537.36`;
}

/**
 * One tab of the space's browser: its DevTools session, its element numbers, and everything an
 * agent or a person does to it.
 */
export class Tab {
  url = "about:blank";
  title = "";
  loading = false;
  lastActivity = Date.now();
  dialog: DialogInfo | null = null;
  chooser: { backendNodeId: number; multiple: boolean } | null = null;
  readonly refs = new RefTable();
  device: Device = "desktop";
  viewport: { width: number; height: number } = { ...BROWSER_DESKTOP_VIEWPORT };
  /** Newest note-worthy things that happened since the last result (a download began, a popup opened). */
  readonly notes: string[] = [];
  private readonly collecting = new Set<string>();
  private readonly events: CdpEventRecord[] = [];
  private mainFrameId = "";
  /** How many times the main frame has stopped loading, so `navigate` can tell whether its load already ended. */
  private loadsEnded = 0;
  private dialogWaiters: (() => void)[] = [];

  constructor(
    readonly id: string,
    readonly targetId: string,
    readonly sessionId: string,
    public owner: string,
    private readonly cdp: CdpClient,
    private readonly timing: TabTiming,
    private readonly chromeVersion: () => string,
  ) {}

  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId, timeoutMs);
  }

  async init(): Promise<void> {
    await Promise.all([
      this.call("Page.enable"),
      this.call("Inspector.enable"),
      this.call("DOM.enable"),
      this.call("Accessibility.enable"),
      this.call("Page.setInterceptFileChooserDialog", { enabled: true }),
      // WebMCP (webmcp.ts): every new document gets the shim before its own scripts.
      this.call("Page.addScriptToEvaluateOnNewDocument", { source: `${WEBMCP_SHIM};${PAGE_PICKERS}` }),
    ]);
    const tree = await this.call<{ frameTree: { frame: { id: string; url: string } } }>("Page.getFrameTree");
    this.mainFrameId = tree.frameTree.frame.id;
    this.url = tree.frameTree.frame.url;
    // A page that was already open (a tab found again after a restart) gets it now; its earlier tools are lost.
    if (/^https?:/.test(this.url))
      await this.call("Runtime.evaluate", { expression: `${WEBMCP_SHIM};${PAGE_PICKERS}` }).catch(
        () => undefined,
      );
  }

  /** Sets the viewport and the browser identity a device implies. */
  async applyDevice(device: Device, size?: { width: number; height: number }): Promise<void> {
    const base = device === "mobile" ? BROWSER_MOBILE_VIEWPORT : BROWSER_DESKTOP_VIEWPORT;
    const view = size ?? base;
    this.device = device;
    this.viewport = { width: view.width, height: view.height };
    await this.call("Emulation.setDeviceMetricsOverride", {
      width: view.width,
      height: view.height,
      deviceScaleFactor: 1,
      mobile: device === "mobile",
    });
    await this.call("Emulation.setTouchEmulationEnabled", { enabled: device === "mobile" });
    await this.call("Emulation.setUserAgentOverride", {
      userAgent: (device === "mobile" ? mobileUserAgent : desktopUserAgent)(this.chromeVersion()),
    });
  }

  // -- events ---------------------------------------------------------------

  handleEvent(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case "Page.frameStartedLoading":
        if (params.frameId === this.mainFrameId) this.loading = true;
        break;
      case "Page.frameStoppedLoading":
        if (params.frameId === this.mainFrameId) {
          this.loading = false;
          this.loadsEnded += 1;
        }
        break;
      case "Page.frameNavigated": {
        const frame = params.frame as { id: string; url: string; parentId?: string };
        if (!frame.parentId) {
          this.mainFrameId = frame.id;
          this.url = frame.url;
          // The old page's elements are gone; their numbers must not point at the new page's.
          this.refs.clear();
        }
        break;
      }
      case "Page.navigatedWithinDocument":
        if (params.frameId === this.mainFrameId) this.url = String(params.url);
        break;
      case "Page.javascriptDialogOpening":
        for (const w of this.dialogWaiters.splice(0)) w();
        this.dialog = {
          kind: params.type as DialogInfo["kind"],
          message: String(params.message ?? ""),
          ...(typeof params.defaultPrompt === "string" ? { defaultPrompt: params.defaultPrompt } : {}),
        };
        break;
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        break;
      case "Page.fileChooserOpened":
        if (typeof params.backendNodeId === "number")
          this.chooser = { backendNodeId: params.backendNodeId, multiple: params.mode === "selectMultiple" };
        break;
      default:
    }
    const domain = method.split(".")[0] as string;
    if (this.collecting.has(domain)) {
      this.events.push({ method, params });
      if (this.events.length > MAX_EVENTS) this.events.shift();
    }
  }

  /** Resolves when a dialog opens (at once, if one is open already). */
  dialogOpened(): Promise<void> {
    if (this.dialog) return Promise.resolve();
    return new Promise((resolve) => this.dialogWaiters.push(resolve));
  }

  async collect(domains: string[]): Promise<CdpEventRecord[]> {
    for (const d of domains) {
      if (!this.collecting.has(d)) {
        this.collecting.add(d);
        const enable = d === "Console" ? "Console.enable" : `${d}.enable`;
        await this.call(enable).catch(() => undefined);
      }
    }
    return this.events
      .splice(0, this.events.length)
      .filter((e) => domains.includes(e.method.split(".")[0] as string));
  }

  // -- reading --------------------------------------------------------------

  /** Runs after an action: waits for the page to stop loading, up to the tool timeout. */
  async settle(since = Date.now()): Promise<"ok" | "timeout"> {
    const deadline = since + this.timing.toolTimeoutMs;
    await sleep(this.timing.settleMs);
    for (let round = 0; round < 2; round++) {
      while (this.loading) {
        if (Date.now() > deadline) return "timeout";
        await sleep(40);
      }
      if (round === 0) await sleep(Math.min(150, this.timing.settleMs));
    }
    return this.loading ? "timeout" : "ok";
  }

  async state(status: "ok" | "timeout" = "ok"): Promise<PageState> {
    const info = await this.cdp
      .send<{ targetInfo: { url: string; title: string } }>("Target.getTargetInfo", {
        targetId: this.targetId,
      })
      .catch(() => undefined);
    if (info) {
      this.url = info.targetInfo.url;
      this.title = info.targetInfo.title;
    }
    const notes = this.notes.splice(0, this.notes.length);
    if (this.dialog) {
      notes.push(
        `A ${this.dialog.kind} dialog is open: "${this.dialog.message}". Answer it with browser.handleDialog before anything else.`,
      );
      return {
        tabId: this.id,
        url: this.url,
        title: this.title,
        snapshot: "(blocked by a dialog)",
        truncated: false,
        status,
        notes,
      };
    }
    if (this.chooser) notes.push("A file chooser is open. Answer it with browser.chooseFiles.");
    const { nodes } = await this.call<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
    const snap = renderSnapshot(nodes, this.refs);
    return {
      tabId: this.id,
      url: this.url,
      title: this.title,
      snapshot: snap.text,
      truncated: snap.truncated,
      status,
      notes,
    };
  }

  // -- acting ---------------------------------------------------------------

  private node(ref: number): number {
    const id = this.refs.backendNode(ref);
    if (id === undefined)
      throw new ApiError(
        "invalid_input",
        `There is no element ${ref} on this page. Take a snapshot with browser.snapshot and use a number from it.`,
      );
    return id;
  }

  private async center(backendNodeId: number, what: string): Promise<{ x: number; y: number }> {
    try {
      await this.call("DOM.scrollIntoViewIfNeeded", { backendNodeId });
      const { quads } = await this.call<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId });
      const q = quads[0];
      if (!q || q.length < 8)
        throw new ApiError(
          "conflict",
          `${what} isn't visible on the page. Scroll to it, or open its menu first.`,
        );
      const xs = [q[0], q[2], q[4], q[6]] as number[];
      const ys = [q[1], q[3], q[5], q[7]] as number[];
      return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
    } catch (err) {
      if (err instanceof CdpError) throw gone(what);
      throw err;
    }
  }

  async click(ref: number, double: boolean): Promise<void> {
    const { x, y } = await this.center(this.node(ref), `Element ${ref}`);
    await this.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (let n = 1; n <= (double ? 2 : 1); n++) {
      await this.call("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        buttons: 1,
        clickCount: n,
      });
      await this.call("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        buttons: 0,
        clickCount: n,
      });
    }
  }

  private async resolve(backendNodeId: number, what: string): Promise<string> {
    try {
      const { object } = await this.call<{ object: { objectId: string } }>("DOM.resolveNode", {
        backendNodeId,
      });
      return object.objectId;
    } catch (err) {
      if (err instanceof CdpError) throw gone(what);
      throw err;
    }
  }

  private async callOn<T>(objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await this.call<{
      result: { value?: T };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    }>("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      const detail = r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text;
      throw new ApiError("invalid_input", detail.replace(/^Error: /, ""));
    }
    return r.result.value as T;
  }

  async type(ref: number, text: string, opts: { append: boolean; submit: boolean }): Promise<void> {
    const backendNodeId = this.node(ref);
    const objectId = await this.resolve(backendNodeId, `Element ${ref}`);
    const kind = await this.callOn<string>(
      objectId,
      `function(){ const t=(this.type||'').toLowerCase(); const ac=(this.autocomplete||'').toLowerCase(); return t==='password'||ac==='one-time-code'||ac.startsWith('cc-')?'secret':'ok'; }`,
    );
    if (kind === "secret") {
      throw new ApiError(
        "forbidden",
        "That field takes a password, a one-time code or card details, which agents never type. Use browser.handToPerson so a person enters it.",
      );
    }
    await this.call("DOM.focus", { backendNodeId });
    await this.callOn(
      objectId,
      `function(append){
        if (this.isContentEditable) { const s=getSelection(), r=document.createRange(); r.selectNodeContents(this); if (append) r.collapse(false); s.removeAllRanges(); s.addRange(r); }
        else if (typeof this.select==='function') { try { if (append) { const n=(this.value||'').length; this.setSelectionRange(n,n); } else this.select(); } catch { this.select(); } }
      }`,
      [opts.append],
    );
    if (text.length > 0) await this.call("Input.insertText", { text });
    else if (!opts.append) await this.press("Delete");
    if (opts.submit) await this.press("Enter");
  }

  async press(chord: string, ref?: number): Promise<void> {
    const parsed = parseChord(chord);
    if (!parsed)
      throw new ApiError(
        "invalid_input",
        `"${chord}" is not a key I know. Use names such as Enter, Escape, Tab, ArrowDown, F5, a single character, or a chord such as Control+A.`,
      );
    if (ref !== undefined) await this.call("DOM.focus", { backendNodeId: this.node(ref) });
    const { modifiers, keys, key } = parsed;
    const event = (action: "down" | "up", k: KeySpec) =>
      this.call("Input.dispatchKeyEvent", keyEvent({ action, key: k.key, code: k.code, modifiers }));
    for (const m of keys) await event("down", m);
    await event("down", key);
    await event("up", key);
    for (const m of [...keys].reverse()) await event("up", m);
  }

  async scroll(direction: "up" | "down", pixels?: number, ref?: number): Promise<void> {
    const at =
      ref === undefined
        ? { x: this.viewport.width / 2, y: this.viewport.height / 2 }
        : await this.center(this.node(ref), `Element ${ref}`);
    const amount = pixels ?? Math.round(this.viewport.height * 0.8);
    await this.call("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: at.x,
      y: at.y,
      deltaX: 0,
      deltaY: direction === "down" ? amount : -amount,
    });
    await sleep(Math.min(250, this.timing.settleMs + 100));
  }

  async selectOption(ref: number, values: string[]): Promise<void> {
    const objectId = await this.resolve(this.node(ref), `Element ${ref}`);
    const r = await this.callOn<{ chosen: number; options: string[]; error?: string }>(
      objectId,
      `function(vals){
        if (this.tagName !== 'SELECT') return { chosen: 0, options: [], error: 'That element is not a native select. Click it to open its menu, then click the option.' };
        const want = new Set(vals); let n = 0; const names = [];
        for (const o of this.options) { const hit = want.has(o.value) || want.has(o.label) || want.has(o.text.trim()); names.push(o.label || o.text.trim()); o.selected = hit; if (hit) n++; }
        if (n > 0) { this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }
        return { chosen: n, options: names };
      }`,
      [values],
    );
    if (r.error) throw new ApiError("invalid_input", r.error);
    if (r.chosen === 0)
      throw new ApiError(
        "invalid_input",
        `None of ${JSON.stringify(values)} is an option. The options are: ${r.options.join(", ")}.`,
      );
  }

  async setDate(ref: number, value: string): Promise<void> {
    const objectId = await this.resolve(this.node(ref), `Element ${ref}`);
    const r = await this.callOn<{ ok: boolean; type: string }>(
      objectId,
      `function(v){
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(this, v);
        this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: this.value === v, type: this.type };
      }`,
      [value],
    );
    if (!r.ok)
      throw new ApiError(
        "invalid_input",
        `The ${r.type} field didn't accept "${value}". Dates are 2026-03-14, times 09:30, date and time 2026-03-14T09:30.`,
      );
  }

  async screenshot(
    ref: number | undefined,
    fullPage: boolean,
  ): Promise<{ bytes: Buffer; width: number; height: number }> {
    const params: Record<string, unknown> = { format: "png" };
    if (ref !== undefined) {
      const backendNodeId = this.node(ref);
      await this.call("DOM.scrollIntoViewIfNeeded", { backendNodeId }).catch(() => undefined);
      const { quads } = await this.call<{ quads: number[][] }>("DOM.getContentQuads", {
        backendNodeId,
      }).catch(() => ({ quads: [] as number[][] }));
      const q = quads[0];
      if (!q || q.length < 8)
        throw new ApiError(
          "conflict",
          `Element ${ref} isn't visible, so there is nothing to photograph. Scroll to it first.`,
        );
      const xs = [q[0], q[2], q[4], q[6]] as number[];
      const ys = [q[1], q[3], q[5], q[7]] as number[];
      params.clip = {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
        height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
        scale: 1,
      };
      params.captureBeyondViewport = true;
    } else if (fullPage) {
      const m = await this.call<{ cssContentSize: { width: number; height: number } }>(
        "Page.getLayoutMetrics",
      );
      params.clip = {
        x: 0,
        y: 0,
        width: m.cssContentSize.width,
        height: Math.min(m.cssContentSize.height, 16_000),
        scale: 1,
      };
      params.captureBeyondViewport = true;
    }
    const { data } = await this.call<{ data: string }>("Page.captureScreenshot", params, 30_000);
    const bytes = Buffer.from(data, "base64");
    return { bytes, ...pngSize(bytes) };
  }

  async navigate(url: string): Promise<void> {
    const before = this.loadsEnded;
    const r = await this.call<{ errorText?: string; loaderId?: string; frameId?: string }>("Page.navigate", {
      url,
    });
    // A new document is on its way (a loaderId), but Chrome may say so (Page.frameStartedLoading) only after
    // `settle` has looked: on a cold browser the page was then read before it loaded, blank, titled by its address.
    // Loading from now on, unless its load already ended before this answer (CDP keeps the order).
    if (!r.errorText && r.loaderId && this.loadsEnded === before) {
      if (r.frameId) this.mainFrameId = r.frameId;
      this.loading = true;
    }
    if (r.errorText) {
      throw new ApiError(
        "unavailable",
        `The page didn't load (${r.errorText.replace(/^net::/, "")}). Check the address, or that the site is allowed by the space's network policy.`,
      );
    }
  }

  async back(): Promise<boolean> {
    return this.go(-1);
  }

  /** Moves through the tab's history: -1 is back, 1 is forward. False when there is no such page. */
  async go(delta: -1 | 1): Promise<boolean> {
    const h = await this.call<{ currentIndex: number; entries: { id: number }[] }>(
      "Page.getNavigationHistory",
    );
    const entry = h.entries[h.currentIndex + delta];
    if (!entry) return false;
    await this.call("Page.navigateToHistoryEntry", { entryId: entry.id });
    return true;
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    if (!this.dialog) throw new ApiError("conflict", "No dialog is open.");
    await this.call("Page.handleJavaScriptDialog", {
      accept,
      ...(promptText === undefined ? {} : { promptText }),
    });
    this.dialog = null;
  }

  async chooseFiles(paths: string[]): Promise<void> {
    const c = this.chooser;
    if (!c)
      throw new ApiError(
        "conflict",
        "No file chooser is open. Click the page's upload button first, then call this.",
      );
    if (paths.length > 1 && !c.multiple) throw new ApiError("invalid_input", "This chooser takes one file.");
    await this.call("DOM.setFileInputFiles", { files: paths, backendNodeId: c.backendNodeId });
    this.chooser = null;
  }

  // -- tools the page offers (WebMCP) ----------------------------------------

  private async evaluate<T>(expression: string, timeoutMs?: number): Promise<T> {
    const r = await this.call<{
      result: { value?: T };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      const detail = r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text;
      throw new ApiError("unavailable", `The page couldn't be asked for its tools (${detail}).`);
    }
    return r.result.value as T;
  }

  /** The WebMCP tools the page in this tab offers. */
  pageTools(): Promise<PageToolList> {
    return this.evaluate<PageToolList>(listExpression());
  }

  /** Calls one WebMCP tool in the page; the page gives up after `timeoutMs`, and the server a little later. */
  callPageTool(
    name: string,
    input: unknown,
    origin: string | undefined,
    timeoutMs: number,
  ): Promise<PageToolOutcome> {
    return this.evaluate<PageToolOutcome>(callExpression(name, input, origin, timeoutMs), timeoutMs + 5_000);
  }

  /** The address a frame element shows, for browser.openFrame. */
  async frameUrl(ref: number): Promise<string> {
    const { node } = await this.call<{
      node: { frameId?: string; contentDocument?: { documentURL?: string }; attributes?: string[] };
    }>("DOM.describeNode", { backendNodeId: this.node(ref), depth: 1 }).catch(() => {
      throw gone(`Element ${ref}`);
    });
    if (!node.frameId) throw new ApiError("invalid_input", `Element ${ref} is not a frame.`);
    const tree = await this.call<{ frameTree: FrameTree }>("Page.getFrameTree");
    const found = findFrame(tree.frameTree, node.frameId);
    const url = found?.frame.url || node.contentDocument?.documentURL;
    if (!url)
      throw new ApiError("conflict", "That frame has no address yet. Wait for it to load and try again.");
    return url;
  }
}

interface FrameTree {
  frame: { id: string; url: string };
  childFrames?: FrameTree[];
}

function findFrame(tree: FrameTree, id: string): FrameTree | undefined {
  if (tree.frame.id === id) return tree;
  for (const c of tree.childFrames ?? []) {
    const f = findFrame(c, id);
    if (f) return f;
  }
  return undefined;
}

/** Width and height from a PNG's header. */
export function pngSize(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) return { width: 0, height: 0 };
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
