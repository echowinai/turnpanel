import { ChevronRightIcon, PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { integrationTools } from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { Labeled, Outcome, Select, Switch } from "../design/kit";
import { openExternal } from "../shell/desktop";
import type { Connection, Route, Target } from "./model";

/** Opens the sign-in page for a connection that needs it. The server finishes the sign-in at its own callback. */
export function useSignIn(spaceId: string) {
  const client = useQueryClient();
  const authorize = useToolMutation("integrations.authorize", { space: spaceId });
  const start = (c: Pick<Connection, "id" | "owner">, done?: () => void) =>
    authorize.mutate(
      { connectionId: c.id, owner: c.owner },
      {
        onSuccess: (a) => {
          if (a.status === "redirect") openExternal(a.url);
          void client.invalidateQueries({ queryKey: toolKey("integrations.list", spaceId) });
          done?.();
        },
      },
    );
  return { start, pending: authorize.isPending, error: authorize.error, reset: authorize.reset };
}

/** One `NAME=value` per line. Returns the first line that isn't one. */
export function parseEnv(text: string): { env: Record<string, string>; bad: string | null } {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf("=");
    const key = at > 0 ? line.slice(0, at).trim() : "";
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) return { env, bad: line };
    env[key] = line.slice(at + 1);
  }
  return { env, bad: null };
}

/** An HTTP header name (RFC 9110 token), as the server checks it. */
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

export const TRANSPORT_OPTIONS = [
  { value: "auto", label: "Automatic" },
  { value: "http", label: "Streamable HTTP" },
  { value: "sse", label: "SSE" },
];

/** Values for the custom server form, none of them secret: what the person still types is the key. */
export interface Prefill {
  url?: string | undefined;
  transport?: "http" | "sse" | undefined;
  name?: string | undefined;
  /** The header the key goes in. Authorization is the key field (sent as Bearer); another is a secret header row. */
  header?: string | undefined;
  owner?: "space" | "person" | undefined;
}

const isAuthorization = (header: string | undefined) => header?.toLowerCase() === "authorization";

export interface HeaderRow {
  key: number;
  name: string;
  value: string;
  secret: boolean;
}

let nextRow = 1;
export const newHeaderRow = (over: Partial<HeaderRow> = {}): HeaderRow => ({
  key: nextRow++,
  name: "",
  value: "",
  secret: false,
  ...over,
});

/**
 * Splits header rows into the plain ones and the secret ones. A row left empty is ignored; a name that isn't a
 * header name, or a name without a value, is the first problem returned.
 */
export function splitHeaders(rows: readonly HeaderRow[]): {
  plain: Record<string, string>;
  secret: Record<string, string>;
  bad: string | null;
} {
  const plain: Record<string, string> = {};
  const secret: Record<string, string> = {};
  for (const r of rows) {
    const name = r.name.trim();
    if (!name && !r.value) continue;
    if (!HEADER_NAME.test(name)) return { plain, secret, bad: "Use a header name, such as X-Api-Key." };
    if (!r.value) return { plain, secret, bad: `Give a value for ${name}.` };
    (r.secret ? secret : plain)[name] = r.value;
  }
  return { plain, secret, bad: null };
}

/** Rows of header name, value and a Secret switch, with a button to add one. */
export function HeaderRows({
  rows,
  onChange,
  focusFirstValue = false,
}: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  /** A prefilled secret header: its value is what the person types next. */
  focusFirstValue?: boolean;
}) {
  const set = (key: number, patch: Partial<HeaderRow>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div key={r.key} className="flex flex-wrap items-center gap-2">
          <input
            className={`${field} min-w-0 flex-1 font-mono`}
            aria-label="Header name"
            autoComplete="off"
            placeholder="X-Workspace"
            value={r.name}
            onChange={(e) => set(r.key, { name: e.target.value })}
          />
          <input
            className={`${field} min-w-0 flex-1`}
            aria-label="Header value"
            // biome-ignore lint/a11y/noAutofocus: a prefilled form opened for the person leaves only this value to type.
            autoFocus={focusFirstValue && i === 0}
            type={r.secret ? "password" : "text"}
            autoComplete="off"
            value={r.value}
            onChange={(e) => set(r.key, { value: e.target.value })}
          />
          <span className="flex items-center gap-2 text-micro text-ink-muted">
            Secret
            <Switch label="Secret" checked={r.secret} onCheckedChange={(secret) => set(r.key, { secret })} />
          </span>
          <IconButton label="Remove header" onClick={() => onChange(rows.filter((x) => x.key !== r.key))}>
            <XMarkIcon aria-hidden="true" className="size-4" />
          </IconButton>
        </div>
      ))}
      <Button
        size="sm"
        variant="neutral"
        className="w-fit"
        onClick={() => onChange([...rows, newHeaderRow()])}
      >
        <PlusIcon aria-hidden="true" className="size-4" />
        Add a header
      </Button>
    </div>
  );
}

/** The OAuth fields for a server that doesn't let TurnPanel register itself. */
export function OAuthFields({
  scope,
  clientId,
  clientSecret,
  onChange,
  secretHint = "Write-only: it can't be shown again.",
}: {
  scope: string;
  clientId: string;
  clientSecret: string;
  onChange: (patch: { scope?: string; clientId?: string; clientSecret?: string }) => void;
  secretHint?: string;
}) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-ui font-medium text-ink-muted">OAuth</legend>
      <p className="text-micro text-ink-subtle">
        Only needed for servers that don't let TurnPanel register itself.
      </p>
      <Labeled label="Scopes" hint="Separated by spaces. Leave empty for the server's default.">
        <input
          className={`${field} font-mono`}
          autoComplete="off"
          value={scope}
          onChange={(e) => onChange({ scope: e.target.value })}
        />
      </Labeled>
      <Labeled label="Client ID">
        <input
          className={`${field} font-mono`}
          autoComplete="off"
          value={clientId}
          onChange={(e) => onChange({ clientId: e.target.value })}
        />
      </Labeled>
      <Labeled label="Client secret" hint={secretHint}>
        <input
          className={field}
          type="password"
          autoComplete="off"
          value={clientSecret}
          onChange={(e) => onChange({ clientSecret: e.target.value })}
        />
      </Labeled>
    </fieldset>
  );
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * The setup form for one service: the way in (when there is more than one), what that way needs, who the
 * connection belongs to, and the key if it uses one. A way that needs an address or a command asks for it.
 */
export function ConnectForm({
  spaceId,
  target,
  initialRoute,
  prefill,
  mayConnectSpace,
  mayConnectPerson,
  submitLabel = "Connect",
  onCancel,
  onConnected,
}: {
  spaceId: string;
  target: Target;
  initialRoute?: string;
  prefill?: Prefill;
  mayConnectSpace: boolean;
  mayConnectPerson: boolean;
  submitLabel?: string;
  onCancel: () => void;
  onConnected: (c: Connection) => void;
}) {
  const client = useQueryClient();
  const connect = useToolMutation("integrations.connect", { space: spaceId });
  const signIn = useSignIn(spaceId);
  const templates = useTool("integrations.templates.list", {}, { space: spaceId });
  const [routeId, setRouteId] = useState(initialRoute ?? target.routes[0]?.id ?? "");
  const route: Route | undefined = target.routes.find((r) => r.id === routeId) ?? target.routes[0];
  const [url, setUrl] = useState(prefill?.url ?? "");
  const [name, setName] = useState(prefill?.name?.toLowerCase() ?? "");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [envText, setEnvText] = useState("");
  const [credential, setCredential] = useState("");
  const [personal, setPersonal] = useState(
    !mayConnectSpace || (prefill?.owner === "person" && mayConnectPerson),
  );
  const [templateId, setTemplateId] = useState("");
  // A secret header other than Authorization waits in More options, open, with its name filled in.
  const customHeader = prefill?.header && !isAuthorization(prefill.header) ? prefill.header : undefined;
  const [moreOpen, setMoreOpen] = useState(Boolean(customHeader || prefill?.transport));
  const [transport, setTransport] = useState<string>(prefill?.transport ?? "auto");
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>(() =>
    customHeader ? [newHeaderRow({ name: customHeader, secret: true })] : [],
  );
  const [oauth, setOauth] = useState({ scope: "", clientId: "", clientSecret: "" });
  const [problem, setProblem] = useState<{ field: string; text: string } | null>(null);

  const remote = route?.kind === "remote_mcp" || route?.kind === "hub";
  const needsUrl = remote && !route?.settings.url;
  const needsCommand = route?.kind === "stdio_mcp" && !route?.settings.command;
  const usable = (templates.data?.items ?? []).filter((t) => t.target === target.id && t.route === route?.id);
  const chosen = usable.find((t) => t.id === templateId);
  const fromTemplate = Boolean(chosen);
  const wantsKey = route ? route.auth !== "oauth" : false;
  // An OAuth server can also take a key; a key-only way must have one.
  const keyRequired = route?.auth === "key";
  // A server added by hand is named after its host or program unless the person names it (the server does the same).
  const suggested =
    target.id === "custom"
      ? integrationTools.suggestConnectionName({
          url: url.trim(),
          command: command.trim(),
          args: lines(args),
        })
      : undefined;

  const submit = () => {
    if (!route) return;
    const fail = (f: string, text: string) => setProblem({ field: f, text });
    if (needsUrl && !fromTemplate && !url.trim()) return fail("url", "Give the server's address.");
    if (needsCommand && !command.trim()) return fail("command", "Give the command to run.");
    if (keyRequired && !credential) return fail("credential", "Paste the API key or token.");
    const env = parseEnv(envText);
    if (env.bad) return fail("env", `"${env.bad}" isn't NAME=value.`);
    // A name other configs use, such as founder-outreach, is saved as founderoutreach (the server does the same).
    const saved = name ? integrationTools.toConnectionName(name) : undefined;
    if (name && !saved) return fail("name", integrationTools.CONNECTION_NAME_RULE);
    const headers = remote ? splitHeaders(headerRows) : null;
    if (headers?.bad) {
      setMoreOpen(true);
      return fail("headers", headers.bad);
    }
    setProblem(null);
    const oauthSettings = {
      ...(oauth.scope.trim() ? { scope: oauth.scope.trim() } : {}),
      ...(oauth.clientId.trim() ? { clientId: oauth.clientId.trim() } : {}),
    };
    const plain = headers?.plain ?? {};
    const secret = headers?.secret ?? {};
    const withOAuth = remote && route.auth !== "key";
    connect.mutate(
      {
        target: target.id,
        route: route.id,
        owner: personal ? "person" : "space",
        settings: {
          ...(saved ? { name: saved } : {}),
          ...(needsUrl && url.trim() ? { url: url.trim() } : {}),
          ...(needsCommand ? { command: command.trim() } : {}),
          ...(needsCommand && lines(args).length ? { args: lines(args) } : {}),
          ...(route.kind === "stdio_mcp" && Object.keys(env.env).length ? { env: env.env } : {}),
          ...(remote && transport !== "auto" ? { transport: transport as "http" | "sse" } : {}),
          ...(Object.keys(plain).length ? { headers: plain } : {}),
          ...(withOAuth && Object.keys(oauthSettings).length ? { oauth: oauthSettings } : {}),
        },
        ...(credential ? { credential } : {}),
        ...(Object.keys(secret).length ? { secretHeaders: secret } : {}),
        ...(withOAuth && oauth.clientSecret ? { oauthClientSecret: oauth.clientSecret } : {}),
        ...(fromTemplate ? { templateId } : {}),
      },
      {
        onSuccess: (info) => {
          void client.invalidateQueries({ queryKey: toolKey("integrations.list", spaceId) });
          if (info.state === "needs_authorization") signIn.start(info);
          onConnected(info);
        },
      },
    );
  };
  const err = (f: string) => (problem?.field === f ? problem.text : null);

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {target.routes.length > 1 ? (
        <Labeled label="Way to connect" hint={route?.summary}>
          <Select
            label="Way to connect"
            value={route?.id ?? ""}
            onValueChange={(v) => {
              setRouteId(v);
              setProblem(null);
            }}
            options={target.routes.map((r) => ({ value: r.id, label: r.label }))}
          />
        </Labeled>
      ) : route ? (
        <p className="text-ui text-ink-muted">{route.summary}</p>
      ) : null}
      {usable.length > 0 ? (
        <Labeled
          label="Start from an organization template"
          hint="Its address and settings are filled in for you."
        >
          <Select
            label="Start from an organization template"
            value={templateId || "none"}
            onValueChange={(v) => setTemplateId(v === "none" ? "" : v)}
            options={[
              { value: "none", label: "None" },
              ...usable.map((t) => ({ value: t.id, label: t.settings.name ?? t.settings.url ?? t.id })),
            ]}
          />
        </Labeled>
      ) : null}
      {needsUrl && !fromTemplate ? (
        <Labeled
          label="Server address"
          hint="The full https:// address of its MCP endpoint."
          error={err("url")}
        >
          <input
            className={field}
            inputMode="url"
            autoComplete="off"
            placeholder="https://mcp.example.org/mcp"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setProblem(null);
            }}
          />
        </Labeled>
      ) : null}
      {needsCommand ? (
        <>
          <Labeled label="Command" error={err("command")}>
            <input
              className={`${field} font-mono`}
              autoComplete="off"
              placeholder="npx"
              value={command}
              onChange={(e) => {
                setCommand(e.target.value);
                setProblem(null);
              }}
            />
          </Labeled>
          <Labeled label="Arguments" hint="One per line.">
            <textarea
              className={`${field} h-auto min-h-20 py-2 font-mono`}
              value={args}
              onChange={(e) => setArgs(e.target.value)}
            />
          </Labeled>
        </>
      ) : null}
      {route?.kind === "stdio_mcp" ? (
        <Labeled
          label="Environment"
          hint="NAME=value, one per line. Plain values only: a secret can't go to a local server yet."
          error={err("env")}
        >
          <textarea
            className={`${field} h-auto min-h-16 py-2 font-mono`}
            value={envText}
            onChange={(e) => {
              setEnvText(e.target.value);
              setProblem(null);
            }}
          />
        </Labeled>
      ) : null}
      {wantsKey && route?.kind !== "stdio_mcp" ? (
        <Labeled
          label={keyRequired ? "API key or token" : "API key or token (optional)"}
          hint={
            target.id === "custom"
              ? "Sent as Authorization: Bearer <key>, so paste the key alone. Write-only: it can't be shown again."
              : "Write-only: it can't be shown again."
          }
          error={err("credential")}
        >
          <input
            className={field}
            type="password"
            autoComplete="off"
            // biome-ignore lint/a11y/noAutofocus: a prefilled form opened for the person leaves only the key to type.
            autoFocus={isAuthorization(prefill?.header)}
            value={credential}
            onChange={(e) => {
              setCredential(e.target.value);
              setProblem(null);
            }}
          />
        </Labeled>
      ) : null}
      <Labeled
        label="Name"
        hint={
          name && integrationTools.toConnectionName(name) && integrationTools.toConnectionName(name) !== name
            ? `Saved as ${integrationTools.toConnectionName(name)}: its tools are called int.<name>.<tool>.`
            : suggested
              ? `Its tools are called int.<name>.<tool>. Leave empty to use ${suggested}.`
              : "Its tools are called int.<name>.<tool>. Leave empty to use the service's name."
        }
        error={err("name")}
      >
        <input
          className={`${field} font-mono`}
          autoComplete="off"
          placeholder={suggested ?? target.id.toLowerCase().replace(/[^a-z0-9]/g, "")}
          value={name}
          onChange={(e) => {
            setName(e.target.value.toLowerCase());
            setProblem(null);
          }}
        />
      </Labeled>
      {mayConnectSpace && mayConnectPerson ? (
        <div className="flex items-center justify-between gap-4">
          <span className="flex flex-col text-ui text-ink">
            Only for me
            <span className="text-micro text-ink-subtle">
              Your own jobs use it. Without this, everyone's jobs in the space can.
            </span>
          </span>
          <Switch label="Only for me" checked={personal} onCheckedChange={setPersonal} />
        </div>
      ) : null}
      {remote ? (
        <div className="flex flex-col gap-3">
          <button
            type="button"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(!moreOpen)}
            className="inline-flex w-fit items-center gap-1.5 rounded-xs text-ui font-medium text-ink-muted hover:text-ink focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
          >
            <ChevronRightIcon
              aria-hidden="true"
              className={`size-3.5 transition-transform duration-100 ${moreOpen ? "rotate-90" : ""}`}
            />
            More options
          </button>
          {moreOpen ? (
            <div className="flex flex-col gap-4 border-l border-line pl-4">
              <Labeled label="Transport" hint="Automatic tries Streamable HTTP and falls back to SSE.">
                <Select
                  label="Transport"
                  value={transport}
                  onValueChange={setTransport}
                  options={TRANSPORT_OPTIONS}
                />
              </Labeled>
              <div className="flex flex-col gap-2">
                <span className="text-ui font-medium text-ink-muted">Headers</span>
                <p className="text-micro text-ink-subtle">
                  Sent with every request. Mark a header Secret when it carries a token.
                </p>
                <HeaderRows
                  focusFirstValue={Boolean(customHeader)}
                  rows={headerRows}
                  onChange={(rows) => {
                    setHeaderRows(rows);
                    setProblem(null);
                  }}
                />
                {err("headers") ? (
                  <span role="alert" className="text-micro text-error-ink">
                    {err("headers")}
                  </span>
                ) : null}
              </div>
              {route?.auth !== "key" ? (
                <OAuthFields {...oauth} onChange={(patch) => setOauth({ ...oauth, ...patch })} />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <Outcome error={connect.error ?? signIn.error} />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={!route || connect.isPending}>
          {connect.isPending ? "Connecting" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
