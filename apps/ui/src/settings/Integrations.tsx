import { PlusIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { pluralise } from "../design/format";
import { Callout, ConfirmDialog, EmptyState, Group, ListRow, Loaded } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { Catalogue } from "../integrations/Catalogue";
import { ConnectionPage } from "../integrations/ConnectionPage";
import { CopyDialog } from "../integrations/CopyDialog";
import { CustomServerPage, type Prefill } from "../integrations/CustomServerPage";
import { GithubIntegration } from "../integrations/GithubIntegration";
import { LinkSpaceDialog, SpaceGrantList } from "../integrations/LinkSpaceDialog";
import { type Connection, STATE_WORDS, whereWords } from "../integrations/model";
import { DOT, TargetMark } from "../integrations/parts";
import { SpaceGlyph } from "../rail/SpaceTile";
import { useSpace } from "../spaces/SpaceLayout";

/**
 * Settings, Integrations: what the space is connected to, and a searchable catalogue of what it can connect.
 * A connection opens on its own page (`?connection=`) with its tools and a way to try each; adding a custom MCP
 * server has a page too (`?view=custom`, or `?target=custom`, the catalogue's id for it). Both are links, so Back and
 * a reload mean the same thing. The `integrations.connect` action fills the custom form in from the address
 * (`url`, `transport`, `name`, `header`, `owner`), so a job hands it to the person with only the secret to type.
 */
const PREFILL = ["url", "transport", "name", "header", "owner"] as const;
const CLEARED = Object.fromEntries(PREFILL.map((k) => [k, null]));

function prefillOf(params: URLSearchParams): Prefill {
  const transport = params.get("transport");
  const owner = params.get("owner");
  return {
    url: params.get("url") ?? undefined,
    transport: transport === "http" || transport === "sse" ? transport : undefined,
    name: params.get("name") ?? undefined,
    header: params.get("header") ?? undefined,
    owner: owner === "space" || owner === "person" ? owner : undefined,
  };
}
export function IntegrationsSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const [params, setParams] = useSearchParams();
  const mayConnectSpace = can("integrations.connect", "space");
  const mayConnectPerson = can("integrations.connect", "person");
  const mayConnect = mayConnectSpace || mayConnectPerson;
  const list = useTool(
    "integrations.list",
    {},
    {
      space: space.id,
      refetchInterval: (query) => (query.state.data?.items.some((i) => i.settings.spaceId) ? 5_000 : false),
    },
  );
  const catalogue = useTool("integrations.catalogue", {}, { space: space.id, enabled: mayConnect });
  const disconnect = useToolMutation("integrations.disconnect", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("integrations.list", space.id) }),
  });
  const [removing, setRemoving] = useState<Connection | null>(null);
  const [linking, setLinking] = useState(false);
  const [copying, setCopying] = useState(false);
  const spaces = useTool("spaces.list", {}, {});
  const spaceOf = (id: string | undefined) => spaces.data?.items.find((s) => s.id === id);
  const copyable = (list.data?.items ?? []).filter((i) => i.owner === "space" && !i.settings.spaceId);
  const links = (list.data?.items ?? []).filter((i) => i.settings.spaceId);

  const go = (changes: Record<string, string | null>, replace = false) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(changes)) {
          if (v === null) next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace },
    );
  const home = () => go({ connection: null, view: null, target: null, ...CLEARED });
  const open = (c: Pick<Connection, "id">) => go({ connection: c.id, view: null, target: null, ...CLEARED });

  const shownId = params.get("connection");
  const wantsCustom = params.get("view") === "custom" || params.get("target") === "custom";
  if (wantsCustom && mayConnect) {
    return (
      <CustomServerPage
        spaceId={space.id}
        catalogue={catalogue}
        mayConnectSpace={mayConnectSpace}
        mayConnectPerson={mayConnectPerson}
        prefill={prefillOf(params)}
        onBack={home}
        onConnected={open}
      />
    );
  }
  if (shownId) {
    const found = list.data?.items.find((i) => i.id === shownId);
    if (list.isPending) return <p className="text-ui text-ink-muted">Loading</p>;
    if (found) return <ConnectionPage connection={found} onBack={home} />;
    // A connection that is gone (disconnected in another tab): fall through to the list.
  }

  const disconnectButton = (i: Connection, label = "Disconnect") =>
    can("integrations.disconnect", i.owner) ? (
      <Button size="sm" variant="ghost" onClick={() => setRemoving(i)}>
        {label}
      </Button>
    ) : null;

  // A connection that needs the person says so with a button, not only a status word: the name link alone
  // didn't read as the way to sign in again. Both open its page: Sign in and a new key for one, and the error
  // with its settings for a failing one.
  const fixButton = (i: Connection) =>
    (i.state === "needs_authorization" || i.state === "failing") &&
    can("integrations.disconnect", i.owner) ? (
      <Button size="sm" variant="neutral" onClick={() => open(i)}>
        {i.state === "needs_authorization" ? "Sign in again" : "Open"}
      </Button>
    ) : null;

  return (
    <>
      {wantsCustom && !mayConnect ? (
        <Callout tone="warning" role="alert">
          You can't add a server in this space. Ask a space admin to add it, or to let you add your own.
        </Callout>
      ) : null}
      <GithubIntegration />
      <Group
        title="Linked spaces"
        note="Tool grants give every job in the source space access to the approved tools."
        actions={
          can("integrations.linkSpace", "space") ? (
            <Button size="sm" variant="neutral" onClick={() => setLinking(true)}>
              <PlusIcon aria-hidden="true" className="size-4" />
              Link a space
            </Button>
          ) : null
        }
      >
        {can("integrations.linkSpace", "space") ? <SpaceGrantList space={space} /> : null}
        <Loaded
          query={list}
          label="Loading linked spaces"
          rows={1}
          empty=""
          isEmpty={(d) => !d.items.some((i) => i.settings.spaceId)}
        >
          {() => (
            <ul aria-label="Linked spaces" className="flex flex-col gap-1">
              {links.map((i) => {
                const target = spaceOf(i.settings.spaceId);
                return (
                  <ListRow
                    key={i.id}
                    leading={target ? <SpaceGlyph space={target} size="sm" /> : <TargetMark label={i.name} />}
                    title={
                      <button
                        type="button"
                        onClick={() => open(i)}
                        className="max-w-full truncate rounded-xs text-left hover:underline focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
                      >
                        {target?.name ?? i.name}
                      </button>
                    }
                    detail={
                      i.lastError ?? `${pluralise(i.tools.length, "tool")}, legacy link using a personal key`
                    }
                    trailing={
                      <>
                        <StatusDot look={DOT[i.state]} small />
                        <span className="text-ui text-ink-muted">{STATE_WORDS[i.state]}</span>
                        {disconnectButton(i, "Unlink")}
                      </>
                    }
                  />
                );
              })}
            </ul>
          )}
        </Loaded>
      </Group>
      <LinkSpaceDialog open={linking} onOpenChange={setLinking} space={space} direction="reach" />
      <CopyDialog open={copying} onOpenChange={setCopying} space={space} connections={copyable} />
      <Group
        title="Connected services"
        note="Jobs in this space can use the tools these services offer."
        actions={
          copyable.length > 0 && can("integrations.disconnect", "space") ? (
            <Button size="sm" variant="neutral" onClick={() => setCopying(true)}>
              Copy to other spaces
            </Button>
          ) : null
        }
      >
        <Loaded
          query={list}
          label="Loading connections"
          empty={
            <EmptyState title="Nothing is connected">
              {mayConnect ? "Pick a service below to give jobs its tools." : "A space admin can connect one."}
            </EmptyState>
          }
          isEmpty={(d) => d.items.every((i) => i.settings.spaceId)}
        >
          {(d) => (
            <ul className="flex flex-col gap-1">
              {d.items
                .filter((i) => !i.settings.spaceId)
                .map((i) => (
                  <ListRow
                    key={i.id}
                    leading={<TargetMark label={i.target} />}
                    title={
                      <button
                        type="button"
                        onClick={() => open(i)}
                        className="max-w-full truncate rounded-xs text-left hover:underline focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--color-splash)]"
                      >
                        {i.name}
                      </button>
                    }
                    detail={
                      i.lastError ??
                      `${whereWords(i)}, ${pluralise(i.tools.length, "tool")}, ${i.owner === "space" ? "for the space" : "yours"}`
                    }
                    trailing={
                      <>
                        <StatusDot look={DOT[i.state]} small />
                        <span className="text-ui text-ink-muted">{STATE_WORDS[i.state]}</span>
                        {fixButton(i)}
                        {disconnectButton(i)}
                      </>
                    }
                  />
                ))}
            </ul>
          )}
        </Loaded>
      </Group>
      {mayConnect ? (
        <Group
          title="Add a service"
          actions={
            <Button size="sm" variant="neutral" onClick={() => go({ view: "custom" })}>
              <PlusIcon aria-hidden="true" className="size-4" />
              Add a custom MCP server
            </Button>
          }
        >
          <Catalogue
            spaceId={space.id}
            query={catalogue}
            connections={list.data?.items ?? []}
            selected={params.get("target")}
            onSelect={(id) => go({ target: id }, true)}
            mayConnectSpace={mayConnectSpace}
            mayConnectPerson={mayConnectPerson}
            onConnected={() => go({ target: null })}
            onAddCustom={() => go({ view: "custom" })}
          />
        </Group>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removing?.settings.spaceId
            ? `Unlink ${spaceOf(removing.settings.spaceId)?.name ?? removing.name}?`
            : `Disconnect ${removing?.name ?? "this service"}?`
        }
        confirmLabel={removing?.settings.spaceId ? "Unlink" : "Disconnect"}
        danger
        pending={disconnect.isPending}
        error={disconnect.error}
        onConfirm={() =>
          removing &&
          disconnect.mutate(
            { connectionId: removing.id, owner: removing.owner },
            { onSuccess: () => setRemoving(null) },
          )
        }
      >
        <p>
          {removing?.settings.spaceId
            ? "Its tools disappear from jobs here at once, and the key it used is revoked."
            : "Its stored credentials are deleted and its tools disappear at once."}
        </p>
      </ConfirmDialog>
    </>
  );
}
