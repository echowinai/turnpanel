/**
 * WebMCP in the agent browser (browser.md section 4, "Tools a page offers"). A page can offer tools to agents
 * through the W3C Web Machine Learning CG's WebMCP draft; TurnPanel lists and calls them for the job that owns
 * the tab, through `browser.pageTools` and `browser.callPageTool`.
 *
 * Chromium has no WebMCP of its own in the builds TurnPanel ships, so every new document gets `WEBMCP_SHIM`
 * first: when the page has no native `document.modelContext` or `navigator.modelContext`, it defines them,
 * keeping registered tools in a closure. Both shapes the draft has had are accepted, since pages are written
 * against either: the current `document.modelContext.registerTool(tool, { signal })` with `getTools` and
 * `executeTool`, and the earlier `navigator.modelContext` with `provideContext`, `registerTool`,
 * `unregisterTool` and `clearContext`. A native implementation is preferred when there is one
 * (`navigator.modelContextTesting`, or a native `document.modelContext` with `getTools` and `executeTool`).
 *
 * The server reaches the tools through one bridge object, a frozen, non-enumerable property of the page's
 * global keyed by `Symbol.for("turnpanel.webmcp")`. It is not secret (a page that looks can find it), only kept
 * out of the page's way: calling it gives a page nothing it couldn't do with its own tools.
 */

/** The bridge's key, so the server's scripts and the shim agree on it. */
export const WEBMCP_BRIDGE_KEY = "turnpanel.webmcp";

/** The largest result, as JSON, a page tool may return to an agent. */
export const PAGE_TOOL_MAX_RESULT_CHARS = 1_000_000;

/** One tool a page offers, as the bridge lists it. */
export interface PageToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema?: unknown;
  annotations?: Record<string, boolean>;
}

export interface PageToolList {
  /** Whether the page is a secure context; WebMCP is only offered on those (https, localhost). */
  secure: boolean;
  origin: string;
  /** `shim`: TurnPanel's own; `native`: the browser's; `unreadable`: the page has a native one TurnPanel can't list. */
  source: "shim" | "native" | "unreadable" | "none";
  tools: PageToolInfo[];
}

export type PageToolOutcome =
  | { ok: true; origin: string; resultJson: string | null; userInteraction: boolean }
  | {
      ok: false;
      origin: string;
      error:
        | "not_found"
        | "invalid_input"
        | "origin_changed"
        | "failed"
        | "timeout"
        | "too_large"
        | "insecure";
      message: string;
      errorName?: string;
      userInteraction?: boolean;
    };

/**
 * Runs in the page before its own scripts (Page.addScriptToEvaluateOnNewDocument), and once in a page already
 * open when the tab is attached. Plain JavaScript: it runs in the page, not in the server.
 */
export const WEBMCP_SHIM = `(() => {
  "use strict";
  const KEY = Symbol.for(${JSON.stringify(WEBMCP_BRIDGE_KEY)});
  const g = globalThis;
  if (Object.prototype.hasOwnProperty.call(g, KEY)) return;
  const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
  const MAX = ${PAGE_TOOL_MAX_RESULT_CHARS};
  const nav = typeof navigator === "object" && navigator ? navigator : null;
  const doc = typeof document === "object" && document ? document : null;
  const secure = g.isSecureContext !== false;
  const origin = () => { try { return String(g.location.origin); } catch { return "null"; } };
  const fail = (name, message) => {
    if (typeof DOMException === "function") return new DOMException(message, name);
    const e = new Error(message); e.name = name; return e;
  };
  const json = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const nativeTesting = nav && nav.modelContextTesting && typeof nav.modelContextTesting.listTools === "function"
    && typeof nav.modelContextTesting.executeTool === "function" ? nav.modelContextTesting : null;
  const nativeDoc = doc && "modelContext" in doc && doc.modelContext && typeof doc.modelContext.getTools === "function"
    && typeof doc.modelContext.executeTool === "function" ? doc.modelContext : null;
  const nativeAny = !!(nav && "modelContext" in nav) || !!(doc && "modelContext" in doc);

  // The page's tools, by name. Only TurnPanel's shim writes here.
  const tools = new Map();
  let docApi = null;

  const changed = () => {
    if (!docApi) return;
    try {
      const ev = typeof Event === "function" ? new Event("toolchange") : null;
      if (ev && typeof docApi.dispatchEvent === "function") docApi.dispatchEvent(ev);
      if (typeof docApi.ontoolchange === "function") docApi.ontoolchange(ev);
    } catch {}
  };

  const check = (tool) => {
    if (!tool || typeof tool !== "object") throw new TypeError("A WebMCP tool is an object with name, description and execute.");
    const name = tool.name;
    if (typeof name !== "string" || !NAME.test(name))
      throw fail("InvalidStateError", "A WebMCP tool's name is 1 to 128 letters, digits, '_', '-' or '.'; got " + JSON.stringify(String(name)) + ".");
    if (typeof tool.description !== "string" || tool.description.length === 0)
      throw fail("InvalidStateError", "The WebMCP tool " + name + " needs a description.");
    if (typeof tool.execute !== "function") throw new TypeError("The WebMCP tool " + name + " needs an execute function.");
    const annotations = {};
    if (tool.annotations && typeof tool.annotations === "object")
      for (const k of Object.keys(tool.annotations)) if (typeof tool.annotations[k] === "boolean") annotations[k] = tool.annotations[k];
    return {
      name,
      title: typeof tool.title === "string" ? tool.title : undefined,
      description: tool.description,
      inputSchema: json(tool.inputSchema),
      annotations,
      tool,
    };
  };

  const add = (tool, options) => {
    const entry = check(tool);
    if (tools.has(entry.name)) throw fail("InvalidStateError", "A WebMCP tool named " + entry.name + " is already registered.");
    const signal = options && options.signal;
    if (signal && signal.aborted) throw signal.reason !== undefined ? signal.reason : fail("AbortError", "Aborted.");
    tools.set(entry.name, entry);
    if (signal && typeof signal.addEventListener === "function")
      signal.addEventListener("abort", () => remove(entry.name, entry), { once: true });
    changed();
    return entry;
  };

  const remove = (name, only) => {
    const e = tools.get(name);
    if (!e || (only && e !== only)) return;
    tools.delete(name);
    changed();
  };

  const info = (e) => {
    const out = { name: e.name, description: e.description };
    if (e.title !== undefined) out.title = e.title;
    if (e.inputSchema !== undefined) out.inputSchema = e.inputSchema;
    if (Object.keys(e.annotations).length > 0) out.annotations = e.annotations;
    return out;
  };

  // Runs one of the shim's tools. The second argument serves both drafts: the current one's options
  // ({ signal }) and the earlier one's client (requestUserInteraction).
  const run = (e, input, signal, onInteraction) =>
    Promise.resolve().then(() =>
      e.tool.execute(input, {
        signal,
        requestUserInteraction: async (cb) => {
          onInteraction();
          return typeof cb === "function" ? await cb() : undefined;
        },
      }),
    );

  if (secure && !nativeAny) {
    const navApi = {
      provideContext(context) {
        const list = context && Array.isArray(context.tools) ? context.tools : [];
        const checked = list.map(check);
        const names = new Set();
        for (const c of checked) {
          if (names.has(c.name)) throw fail("InvalidStateError", "Two WebMCP tools are named " + c.name + ".");
          names.add(c.name);
        }
        tools.clear();
        for (const c of checked) tools.set(c.name, c);
        changed();
      },
      clearContext() {
        tools.clear();
        changed();
      },
      registerTool(tool, options) {
        const e = add(tool, options);
        return { unregister: () => remove(e.name, e) };
      },
      unregisterTool(name) {
        remove(String(name));
      },
    };
    docApi = typeof EventTarget === "function" ? new EventTarget() : {};
    docApi.ontoolchange = null;
    docApi.registerTool = (tool, options) =>
      new Promise((resolve, reject) => {
        try {
          add(tool, options);
          resolve(undefined);
        } catch (err) {
          reject(err);
        }
      });
    docApi.getTools = async () => [...tools.values()].map((e) => ({ ...info(e), origin: origin(), window: g }));
    docApi.executeTool = async (tool, input, options) => {
      const name = typeof tool === "string" ? tool : tool && tool.name;
      const e = tools.get(name);
      if (!e) throw fail("NotFoundError", "No such tool.");
      const result = await run(e, json(input === undefined ? {} : input), options && options.signal, () => {});
      return JSON.stringify(result === undefined ? null : result);
    };
    try {
      Object.defineProperty(nav, "modelContext", { value: navApi, configurable: true, enumerable: true, writable: true });
    } catch {}
    try {
      Object.defineProperty(doc, "modelContext", { value: docApi, configurable: true, enumerable: true, writable: true });
    } catch {}
  }

  const source = () => (!secure ? "none" : nativeTesting || nativeDoc ? "native" : nativeAny ? "unreadable" : "shim");

  const parseSchema = (s) => {
    if (typeof s !== "string") return s;
    try { return JSON.parse(s); } catch { return undefined; }
  };

  const list = async () => {
    const src = source();
    let out = [];
    if (src === "shim") out = [...tools.values()].map(info);
    else if (src === "native" && nativeTesting) {
      out = (await nativeTesting.listTools()).map((t) => ({
        name: String(t.name), description: String(t.description || ""),
        ...(t.inputSchema ? { inputSchema: parseSchema(t.inputSchema) } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      }));
    } else if (src === "native") {
      out = (await nativeDoc.getTools()).filter((t) => !t.origin || t.origin === origin()).map((t) => ({
        name: String(t.name), description: String(t.description || ""),
        ...(typeof t.title === "string" ? { title: t.title } : {}),
        ...(t.inputSchema ? { inputSchema: parseSchema(t.inputSchema) } : {}),
        ...(t.annotations ? { annotations: { ...t.annotations } } : {}),
      }));
    }
    return { secure, origin: origin(), source: src, tools: out };
  };

  const call = async (name, inputJson, expectedOrigin, timeoutMs) => {
    const here = origin();
    if (!secure) return { ok: false, origin: here, error: "insecure", message: "WebMCP is only offered on secure pages (https or localhost)." };
    if (expectedOrigin && expectedOrigin !== here)
      return { ok: false, origin: here, error: "origin_changed", message: "The page is now on " + here + ", not " + expectedOrigin + "." };
    if (here === "null") return { ok: false, origin: here, error: "not_found", message: "A page with an opaque origin offers no tools." };
    let input;
    try { input = JSON.parse(inputJson); } catch { input = undefined; }
    if (!input || typeof input !== "object" || Array.isArray(input))
      return { ok: false, origin: here, error: "invalid_input", message: "A WebMCP tool's input is a JSON object." };
    const src = source();
    let userInteraction = false;
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    let job;
    if (src === "shim") {
      const e = tools.get(name);
      if (!e) return { ok: false, origin: here, error: "not_found", message: "The page offers no tool named " + name + "." };
      job = run(e, input, ctl ? ctl.signal : undefined, () => { userInteraction = true; }).then((r) => {
        if (r === undefined) return null;
        const text = JSON.stringify(r);
        if (text === undefined) throw fail("OperationError", "The tool's result can't be turned into JSON.");
        return text;
      });
    } else if (src === "native" && nativeTesting) {
      const known = (await nativeTesting.listTools()).some((t) => t.name === name);
      if (!known) return { ok: false, origin: here, error: "not_found", message: "The page offers no tool named " + name + "." };
      job = Promise.resolve(nativeTesting.executeTool(name, JSON.stringify(input)));
    } else if (src === "native") {
      const t = (await nativeDoc.getTools()).find((x) => x.name === name && (!x.origin || x.origin === here));
      if (!t) return { ok: false, origin: here, error: "not_found", message: "The page offers no tool named " + name + "." };
      job = Promise.resolve(nativeDoc.executeTool(t, input, ctl ? { signal: ctl.signal } : {}));
    } else {
      return { ok: false, origin: here, error: "not_found", message: "The page offers no tools TurnPanel can reach." };
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve("__timeout__"), timeoutMs); });
    try {
      const r = await Promise.race([job.then((v) => ({ v })), late]);
      if (r === "__timeout__") {
        if (ctl) ctl.abort(fail("TimeoutError", "TurnPanel stopped waiting for the tool."));
        return { ok: false, origin: here, error: "timeout", message: "The tool didn't finish within " + Math.round(timeoutMs / 1000) + " seconds.", userInteraction };
      }
      const text = r.v === undefined || r.v === null ? null : String(r.v);
      if (text !== null && text.length > MAX)
        return { ok: false, origin: here, error: "too_large", message: "The tool's result is larger than " + MAX + " characters.", userInteraction };
      return { ok: true, origin: here, resultJson: text, userInteraction };
    } catch (err) {
      const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      const errorName = err && typeof err === "object" && "name" in err ? String(err.name) : undefined;
      return { ok: false, origin: here, error: "failed", message: message || "The tool failed.", ...(errorName ? { errorName } : {}), userInteraction };
    } finally {
      clearTimeout(timer);
    }
  };

  Object.defineProperty(g, KEY, {
    value: Object.freeze({ list, call }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
})();`;

const bridge = `globalThis[Symbol.for(${JSON.stringify(WEBMCP_BRIDGE_KEY)})]`;

/** An expression that answers the page's tools, installing the shim first in a page that predates it. */
export function listExpression(): string {
  return `(async () => { if (!${bridge}) { ${WEBMCP_SHIM} } return await ${bridge}.list(); })()`;
}

/** An expression that calls one page tool. Every value is passed as JSON, never spliced in as code. */
export function callExpression(
  name: string,
  input: unknown,
  origin: string | undefined,
  timeoutMs: number,
): string {
  const args = [name, JSON.stringify(input), origin ?? null, timeoutMs]
    .map((a) => JSON.stringify(a))
    .join(", ");
  return `(async () => { const b = ${bridge}; if (!b) return { ok: false, origin: String(location.origin), error: "not_found", message: "The page offers no tools." }; return await b.call(${args}); })()`;
}
