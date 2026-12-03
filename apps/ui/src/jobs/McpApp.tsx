import { Squares2X2Icon, XMarkIcon } from "@heroicons/react/24/outline";
import { openableElicitationUrl } from "@turnpanel/api";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Button, IconButton } from "../design/button";
import { Outcome } from "../design/kit";
import { useTheme } from "../design/theme";
import type { ToolCall } from "./transcript";

/**
 * MCP Apps (the `ui://` extension, SEP-1865) in the chat: a tool of an integration that declares an interactive
 * view gets a button on its row, and the view opens in a sandboxed frame beside the result (integrations.md section
 * 4). The view is the server's own HTML, so it runs with an opaque origin (`sandbox="allow-scripts"` and no more),
 * under a Content-Security-Policy that lets it reach only the domains its resource declares (none by default), and
 * it can't navigate the page, open windows or submit forms. It gets the call's input and result over the MCP Apps
 * messages; a link it asks to open is shown to the person first. Calling tools from a view isn't offered yet.
 */

export interface AppViewHost {
  view(
    tool: string,
    read: boolean,
  ): Promise<{
    available: boolean;
    uri?: string;
    server?: string;
    html?: string;
    csp?: { connectDomains?: string[]; resourceDomains?: string[] };
  }>;
}

export const AppViewContext = createContext<AppViewHost | null>(null);

/** Whether a call is to an integration's tool, the only ones that can declare a view here. */
export function isIntegrationCall(name: string): boolean {
  return /(^|__|\.)int[._]/.test(name);
}

/** Only scheme and host, nothing a CSP would read as a keyword or a second directive. */
function cleanSources(list: readonly string[] | undefined): string {
  return (list ?? []).filter((d) => /^(https?:\/\/)?[a-z0-9*.-]+(:\d+)?$/i.test(d)).join(" ");
}

/** The view's HTML with TurnPanel's policy first in the document, before anything of the server's can run. */
export function sandboxedDocument(
  html: string,
  csp: { connectDomains?: string[]; resourceDomains?: string[] } | undefined,
): string {
  const resources = cleanSources(csp?.resourceDomains);
  const connect = cleanSources(csp?.connectDomains) || "'none'";
  const policy = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src data: ${resources}`.trim(),
    `media-src data: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `connect-src ${connect}`,
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  return `<meta http-equiv="Content-Security-Policy" content="${policy}">\n${html}`;
}

type Message = { jsonrpc?: string; id?: string | number; method?: string; params?: Record<string, unknown> };

/**
 * What TurnPanel answers a view's message, and what it sends after: the MCP Apps host side, kept apart from the
 * frame so it can be checked on its own.
 */
export function answerAppMessage(
  msg: Message,
  ctx: {
    theme: "light" | "dark";
    input: unknown;
    result: { content: unknown[]; structuredContent?: unknown; isError?: boolean };
    openLink(url: string): boolean;
    resize(height: number): void;
  },
): Message[] {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return [];
  const reply = (result: unknown): Message => ({ jsonrpc: "2.0", id: msg.id, result }) as Message;
  const refuse = (message: string): Message =>
    ({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message } }) as Message;
  switch (msg.method) {
    case "ui/initialize":
      return [
        reply({
          protocolVersion: "2026-01-26",
          hostInfo: { name: "TurnPanel", version: "2" },
          hostCapabilities: { openLinks: {} },
          hostContext: { theme: ctx.theme, displayMode: "inline", availableDisplayModes: ["inline"] },
        }),
        { jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: ctx.input ?? {} } },
        { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: ctx.result },
      ];
    case "ui/notifications/initialized":
      return [];
    case "ui/notifications/size-changed": {
      const h = Number(msg.params?.height);
      if (Number.isFinite(h)) ctx.resize(h);
      return [];
    }
    case "ui/open-link": {
      const url = typeof msg.params?.url === "string" ? msg.params.url : "";
      return [ctx.openLink(url) ? reply({}) : refuse("The person didn't open it.")];
    }
    default:
      return msg.id === undefined ? [] : [refuse(`TurnPanel doesn't offer ${msg.method} to views yet.`)];
  }
}

function AppFrame({
  html,
  csp,
  call,
  onClose,
  title,
}: {
  html: string;
  csp: { connectDomains?: string[]; resourceDomains?: string[] } | undefined;
  call: ToolCall;
  onClose(): void;
  title: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(240);
  const theme = useTheme();
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      const out = answerAppMessage(e.data as Message, {
        theme,
        input: call.input,
        result: call.result ?? { content: call.output ? [{ type: "text", text: call.output }] : [] },
        openLink: (url) => {
          const u = openableElicitationUrl(url);
          if (!u || !window.confirm(`The tool's view wants to open ${u.href}. Open it in a new tab?`))
            return false;
          window.open(u.href, "_blank", "noopener,noreferrer");
          return true;
        },
        resize: (h) => setHeight(Math.max(80, Math.min(800, Math.round(h)))),
      });
      // The frame's origin is opaque ("null"), so it can only be addressed with "*"; only its own window gets it.
      for (const m of out) win.postMessage(m, "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [call, theme]);
  return (
    <div className="flex flex-col gap-1" data-mcp-app>
      <div className="flex items-center gap-2 text-micro text-ink-subtle">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <IconButton label="Close the view" className="!size-8" onClick={onClose}>
          <XMarkIcon aria-hidden="true" className="size-4" />
        </IconButton>
      </div>
      <iframe
        ref={frame}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={sandboxedDocument(html, csp)}
        style={{ height }}
        className="w-full rounded-lg border border-line bg-sheet"
      />
    </div>
  );
}

/** The button that opens an integration tool's view, when it declares one, and the view once opened. */
export function AppViewButton({ call }: { call: ToolCall }) {
  const host = useContext(AppViewContext);
  const [declared, setDeclared] = useState<{ server?: string; uri?: string } | null>(null);
  const [view, setView] = useState<{
    html: string;
    csp?: { connectDomains?: string[]; resourceDomains?: string[] };
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const eligible = Boolean(host) && call.status === "ok" && isIntegrationCall(call.name);
  useEffect(() => {
    if (!eligible || !host) return;
    let live = true;
    host
      .view(call.name, false)
      .then((r) => {
        if (live && r.available)
          setDeclared({ ...(r.server ? { server: r.server } : {}), ...(r.uri ? { uri: r.uri } : {}) });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [eligible, host, call.name]);
  if (!eligible || !declared || !host) return null;
  if (view) {
    return (
      <AppFrame
        html={view.html}
        csp={view.csp}
        call={call}
        title={`${declared.server ?? "The tool"}'s view (${declared.uri ?? "ui://"})`}
        onClose={() => setView(null)}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <Button
        size="sm"
        variant="tonal"
        className="self-start"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setError(null);
          try {
            const r = await host.view(call.name, true);
            if (r.html !== undefined) setView({ html: r.html, ...(r.csp ? { csp: r.csp } : {}) });
          } catch (e) {
            setError(e instanceof Error ? e : new Error("The view didn't load."));
          } finally {
            setPending(false);
          }
        }}
      >
        <Squares2X2Icon aria-hidden="true" className="size-4" />
        Open the tool's view
      </Button>
      {error ? <Outcome error={error} /> : null}
    </div>
  );
}
