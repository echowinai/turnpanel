import { ArrowLeftIcon } from "@heroicons/react/24/outline";
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { Callout, Chip, ErrorBlock, Group, Labeled, RowsSkeleton, type Tone } from "../design/kit";
import { ConnectForm, type Prefill } from "./ConnectForm";

export type { Prefill };

import { type Connection, parseServers } from "./model";

interface ImportResult {
  name: string;
  word: string;
  tone: Tone;
  text: string | null;
}

/** Paste the config Claude Desktop or Cursor uses and connect every server in it. */
function ImportJson({ spaceId, mayConnectSpace }: { spaceId: string; mayConnectSpace: boolean }) {
  const client = useQueryClient();
  const connect = useToolMutation("integrations.connect", { space: spaceId });
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ImportResult[] | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    const parsed = parseServers(text);
    if ("error" in parsed) {
      setError(parsed.error);
      setResults(null);
      return;
    }
    setError(null);
    setBusy(true);
    const out: ImportResult[] = parsed.problems.map((p) => ({
      name: p.name,
      word: "Skipped",
      tone: "neutral",
      text: p.text,
    }));
    for (const server of parsed.servers) {
      try {
        const info = await connect.mutateAsync({
          target: "custom",
          route: server.route,
          owner: mayConnectSpace ? "space" : "person",
          settings: server.settings,
          ...(Object.keys(server.secretHeaders).length ? { secretHeaders: server.secretHeaders } : {}),
        });
        if (info.state === "needs_authorization")
          out.push({
            name: server.name,
            word: "Needs sign-in",
            tone: "warning",
            text: "Open it in the list and sign in.",
          });
        else if (info.state === "failing")
          out.push({ name: server.name, word: "Failed", tone: "danger", text: info.lastError });
        else out.push({ name: server.name, word: "Connected", tone: "success", text: null });
      } catch (e) {
        out.push({
          name: server.name,
          word: "Failed",
          tone: "danger",
          text: e instanceof Error ? e.message : "It didn't connect.",
        });
      }
    }
    setResults(out);
    setBusy(false);
    void client.invalidateQueries({ queryKey: toolKey("integrations.list", spaceId) });
  };

  return (
    <Group
      title="Import a JSON config"
      note={'Paste the "mcpServers" config from Claude Desktop or Cursor to add its servers in one step.'}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <Labeled label="JSON config" hint="Header values are stored as secrets." error={error}>
          <textarea
            className={`${field} h-auto min-h-32 py-2 font-mono`}
            spellCheck={false}
            placeholder={'{"mcpServers": {"notes": {"url": "https://mcp.example.org/mcp"}}}'}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
          />
        </Labeled>
        {results ? (
          <ul aria-label="Import results" className="flex flex-col gap-2">
            {results.map((r) => (
              <li key={r.name} className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2 text-ui text-ink">
                  <span className="font-mono">{r.name}</span>
                  <Chip tone={r.tone}>{r.word}</Chip>
                </span>
                {r.text ? <span className="text-micro text-ink-muted">{r.text}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" variant="neutral" disabled={busy || !text.trim()}>
            {busy ? "Importing" : "Import"}
          </Button>
        </div>
      </form>
    </Group>
  );
}

/**
 * Add an MCP server by hand: a server on the internet or your network, or a program the space runs. It is the
 * catalogue's "Another MCP server" with its two ways in, on a page of its own.
 */
export function CustomServerPage({
  spaceId,
  catalogue,
  mayConnectSpace,
  mayConnectPerson,
  prefill,
  onBack,
  onConnected,
}: {
  spaceId: string;
  catalogue: UseQueryResult<ToolOutput<"integrations.catalogue">, ApiError>;
  mayConnectSpace: boolean;
  mayConnectPerson: boolean;
  /** Filled in by the `integrations.connect` action, usually for a job handing the secret to the person. */
  prefill?: Prefill;
  onBack: () => void;
  onConnected: (c: Connection) => void;
}) {
  const target = catalogue.data?.targets.find((t) => t.id === "custom");
  const prefilled = Boolean(prefill && Object.values(prefill).some(Boolean));
  return (
    <div className="flex max-w-[56ch] flex-col gap-6">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex w-fit items-center gap-1.5 text-micro text-ink-muted hover:text-ink"
      >
        <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
        Integrations
      </button>
      <header className="flex flex-col gap-1">
        <h2 className="font-display text-h3 font-semibold">Add an MCP server</h2>
        <p className="text-ui text-ink-muted">
          A remote server by its address, or a program the space runs. Its tools reach your jobs once it
          connects.
        </p>
      </header>
      {catalogue.isPending ? (
        <RowsSkeleton label="Loading" rows={3} />
      ) : catalogue.isError ? (
        <ErrorBlock error={catalogue.error} onRetry={() => void catalogue.refetch()} />
      ) : !target ? (
        <p className="text-ui text-ink-muted">This organization can't add custom servers.</p>
      ) : (
        <>
          {prefilled ? (
            <Callout tone="info" title="Filled in for you">
              Check the server address before you type a key: the key goes only to that address.
            </Callout>
          ) : null}
          <ConnectForm
            spaceId={spaceId}
            target={target}
            initialRoute="remote"
            {...(prefilled && prefill ? { prefill } : {})}
            mayConnectSpace={mayConnectSpace}
            mayConnectPerson={mayConnectPerson}
            submitLabel="Add server"
            onCancel={onBack}
            onConnected={onConnected}
          />
          <ImportJson spaceId={spaceId} mayConnectSpace={mayConnectSpace} />
        </>
      )}
    </div>
  );
}
