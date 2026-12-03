import { XMarkIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { integrationTools } from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useToolMutation } from "../api/hooks";
import { usePrimaryAddress } from "../api/public-address";
import type { ToolInput } from "../api/tools";
import { Button, field, IconButton } from "../design/button";
import { copyText } from "../design/clipboard";
import { Check, Labeled, Outcome, Select } from "../design/kit";
import {
  type HeaderRow,
  HeaderRows,
  OAuthFields,
  parseEnv,
  splitHeaders,
  TRANSPORT_OPTIONS,
} from "./ConnectForm";
import type { Connection } from "./model";

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

type SecretEdit = { mode: "replace"; value: string } | { mode: "remove" };

/**
 * The edit form on a connection's page (integrations.md section 5). Only what changed is sent: a header taken
 * out goes as an empty value, a secret header is replaced or removed by name, and a key is replaced or cleared.
 */
export function SettingsForm({ spaceId, connection }: { spaceId: string; connection: Connection }) {
  const client = useQueryClient();
  const s = connection.settings;
  const remote = connection.kind === "remote_mcp" || connection.kind === "hub";
  const stdio = connection.kind === "stdio_mcp";
  const address = usePrimaryAddress(remote);
  const callback = address.data && `${address.data.url}/oauth/callback/${connection.id}`;
  const update = useToolMutation("integrations.update", { space: spaceId });
  const [name, setName] = useState(connection.name);
  const [url, setUrl] = useState(s.url ?? "");
  const [transport, setTransport] = useState(s.transport ?? "auto");
  const [plain, setPlain] = useState(() =>
    Object.entries(s.headers ?? {}).map(([name, value]) => ({ name, value })),
  );
  const [added, setAdded] = useState<HeaderRow[]>([]);
  const [secretEdits, setSecretEdits] = useState<Record<string, SecretEdit>>({});
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [oauth, setOauth] = useState({
    scope: s.oauth?.scope ?? "",
    clientId: s.oauth?.clientId ?? "",
    clientSecret: "",
  });
  const [command, setCommand] = useState(s.command ?? "");
  const [args, setArgs] = useState((s.args ?? []).join("\n"));
  const [envText, setEnvText] = useState(
    Object.entries(s.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const edited = () => {
    setProblem(null);
    setSaved(false);
  };
  const setSecret = (name: string, edit: SecretEdit | null) => {
    const next = { ...secretEdits };
    if (edit) next[name] = edit;
    else delete next[name];
    setSecretEdits(next);
    edited();
  };

  const submit = () => {
    const fail = (text: string) => setProblem(text);
    const settings: ToolInput<"integrations.update">["settings"] = {};
    const secretHeaders: Record<string, string> = {};
    let oauthClientSecret: string | undefined;
    const newName = name.trim();
    if (newName !== connection.name) {
      if (!newName) return fail("Give the connection a name.");
      if (!integrationTools.CONNECTION_NAME.test(newName)) return fail(integrationTools.CONNECTION_NAME_RULE);
      settings.name = newName;
    }
    if (remote) {
      if (!url.trim()) return fail("Give the server's address.");
      if (url.trim() !== s.url) settings.url = url.trim();
      if (transport !== "auto" && transport !== s.transport) settings.transport = transport as "http" | "sse";
      const headers: Record<string, string> = {};
      for (const name of Object.keys(s.headers ?? {}))
        if (!plain.some((h) => h.name === name)) headers[name] = "";
      for (const h of plain) if (h.value !== s.headers?.[h.name]) headers[h.name] = h.value;
      const fresh = splitHeaders(added);
      if (fresh.bad) return fail(fresh.bad);
      Object.assign(headers, fresh.plain);
      Object.assign(secretHeaders, fresh.secret);
      for (const [name, edit] of Object.entries(secretEdits)) {
        if (edit.mode === "remove") secretHeaders[name] = "";
        else if (edit.value) secretHeaders[name] = edit.value;
      }
      if (Object.keys(headers).length) settings.headers = headers;
      const scope = oauth.scope.trim();
      const clientId = oauth.clientId.trim();
      if (scope !== (s.oauth?.scope ?? "") || clientId !== (s.oauth?.clientId ?? "")) {
        settings.oauth = { ...(scope ? { scope } : {}), ...(clientId ? { clientId } : {}) };
      }
      if (oauth.clientSecret) oauthClientSecret = oauth.clientSecret;
    }
    if (stdio) {
      if (!command.trim()) return fail("Give the command to run.");
      const env = parseEnv(envText);
      if (env.bad) return fail(`"${env.bad}" isn't NAME=value.`);
      settings.command = command.trim();
      settings.args = lines(args);
      settings.env = env.env;
    }
    setProblem(null);
    update.mutate(
      {
        connectionId: connection.id,
        owner: connection.owner,
        settings,
        ...(key ? { credential: key } : {}),
        ...(clearKey && !key ? { clearCredential: true } : {}),
        ...(Object.keys(secretHeaders).length ? { secretHeaders } : {}),
        ...(oauthClientSecret ? { oauthClientSecret } : {}),
      },
      {
        onSuccess: () => {
          void client.invalidateQueries({ queryKey: toolKey("integrations.list", spaceId) });
          setAdded([]);
          setSecretEdits({});
          setKey("");
          setClearKey(false);
          setOauth((o) => ({ ...o, clientSecret: "" }));
          setSaved(true);
        },
      },
    );
  };

  return (
    <form
      className="flex max-w-[56ch] flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Labeled
        label="Name"
        hint="Its tools are called int.<name>.<tool>. After a rename, their old names keep working too."
      >
        <input
          className={`${field} font-mono`}
          autoComplete="off"
          value={name}
          onChange={(e) => {
            setName(e.target.value.toLowerCase());
            edited();
          }}
        />
      </Labeled>
      {remote ? (
        <>
          <Labeled label="Server address">
            <input
              className={field}
              inputMode="url"
              autoComplete="off"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                edited();
              }}
            />
          </Labeled>
          <Labeled
            label="Transport"
            hint="Streamable HTTP or SSE. A server that has one can't be put back on Automatic."
          >
            <Select
              label="Transport"
              value={transport}
              onValueChange={(v) => {
                setTransport(v);
                edited();
              }}
              options={TRANSPORT_OPTIONS}
            />
          </Labeled>
          <div className="flex flex-col gap-2">
            <span className="text-ui font-medium text-ink-muted">Headers</span>
            {plain.map((h) => (
              <div key={h.name} className="flex items-center gap-2">
                <span className="w-2/5 min-w-0 truncate font-mono text-ui text-ink" title={h.name}>
                  {h.name}
                </span>
                <input
                  className={`${field} min-w-0 flex-1`}
                  aria-label={`Value of ${h.name}`}
                  autoComplete="off"
                  value={h.value}
                  onChange={(e) => {
                    setPlain(plain.map((x) => (x.name === h.name ? { ...x, value: e.target.value } : x)));
                    edited();
                  }}
                />
                <IconButton
                  label={`Remove ${h.name}`}
                  onClick={() => {
                    setPlain(plain.filter((x) => x.name !== h.name));
                    edited();
                  }}
                >
                  <XMarkIcon aria-hidden="true" className="size-4" />
                </IconButton>
              </div>
            ))}
            {(s.secretHeaderNames ?? []).map((name) => {
              const edit = secretEdits[name];
              return (
                <div key={name} className="flex flex-wrap items-center gap-2">
                  <span className="w-2/5 min-w-0 truncate font-mono text-ui text-ink" title={name}>
                    {name}
                  </span>
                  {edit?.mode === "remove" ? (
                    <span className="flex-1 text-ui text-ink-muted">Removed when you save.</span>
                  ) : edit ? (
                    <input
                      className={`${field} min-w-0 flex-1`}
                      type="password"
                      aria-label={`New value of ${name}`}
                      autoComplete="off"
                      value={edit.value}
                      onChange={(e) => setSecret(name, { mode: "replace", value: e.target.value })}
                    />
                  ) : (
                    <span className="flex-1 text-ui text-ink-subtle">Secret, can't be shown</span>
                  )}
                  {edit ? (
                    <Button size="sm" variant="ghost" onClick={() => setSecret(name, null)}>
                      Undo
                    </Button>
                  ) : (
                    <>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Replace ${name}`}
                        onClick={() => setSecret(name, { mode: "replace", value: "" })}
                      >
                        Replace
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove ${name}`}
                        onClick={() => setSecret(name, { mode: "remove" })}
                      >
                        Remove
                      </Button>
                    </>
                  )}
                </div>
              );
            })}
            <HeaderRows
              rows={added}
              onChange={(rows) => {
                setAdded(rows);
                edited();
              }}
            />
          </div>
          <Labeled
            label="Replace key"
            hint="Write-only: it can't be shown again. Leave empty to keep the current one."
          >
            <input
              className={field}
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                edited();
              }}
            />
          </Labeled>
          <Check
            label="Remove key"
            hint="Forget the stored key. A server that uses OAuth signs in instead."
            checked={clearKey}
            onCheckedChange={(v) => {
              setClearKey(v);
              edited();
            }}
          />
          <OAuthFields
            {...oauth}
            secretHint="Write-only. Leave empty to keep the current one."
            onChange={(patch) => {
              setOauth({ ...oauth, ...patch });
              edited();
            }}
          />
          <div className="flex flex-col gap-2">
            <span className="text-ui font-medium text-ink-muted">OAuth return address</span>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-sm bg-well px-3 py-2 font-mono text-micro text-ink">
                {callback ?? (address.isError ? "Couldn’t load the address." : "Checking the address.")}
              </code>
              <Button
                size="sm"
                variant="neutral"
                disabled={!callback}
                onClick={() => callback && void copyText(callback, "Return address")}
              >
                Copy
              </Button>
            </div>
            <span className="text-micro text-ink-subtle">
              Register this address with the client if you use your own.
            </span>
          </div>
        </>
      ) : null}
      {stdio ? (
        <>
          <Labeled label="Command">
            <input
              className={`${field} font-mono`}
              autoComplete="off"
              value={command}
              onChange={(e) => {
                setCommand(e.target.value);
                edited();
              }}
            />
          </Labeled>
          <Labeled label="Arguments" hint="One per line.">
            <textarea
              className={`${field} h-auto min-h-20 py-2 font-mono`}
              value={args}
              onChange={(e) => {
                setArgs(e.target.value);
                edited();
              }}
            />
          </Labeled>
          <Labeled label="Environment" hint="NAME=value, one per line.">
            <textarea
              className={`${field} h-auto min-h-16 py-2 font-mono`}
              value={envText}
              onChange={(e) => {
                setEnvText(e.target.value);
                edited();
              }}
            />
          </Labeled>
        </>
      ) : null}
      <Outcome error={update.error ?? (problem ? new Error(problem) : null)} done={saved ? "Saved." : null} />
      <div className="flex justify-end">
        <Button type="submit" variant="primary" disabled={update.isPending}>
          {update.isPending ? "Saving" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}
