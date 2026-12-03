import { useQueryClient } from "@tanstack/react-query";
import { KEY_SCOPES, type KeyScope } from "@turnpanel/api";
import { useState } from "react";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { usePublicAddress } from "../api/public-address";
import { Button, field } from "../design/button";
import {
  Callout,
  Check,
  Chip,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Labeled,
  ListRow,
  Loaded,
  Outcome,
  Page,
  Select,
} from "../design/kit";
import { Time } from "../design/time";
import { useShellSpaces } from "../shell/context";
import { CopyField } from "./CopyField";
import { mcpAddress } from "./mcp-address";

export { mcpAddress };

export const SCOPES: Record<KeyScope, { label: string; hint: string }> = {
  read: { label: "Read", hint: "Look at jobs, files and memory" },
  act: { label: "Act", hint: "Also start jobs and answer approvals" },
  manage: { label: "Manage", hint: "Also change the space's content" },
};
const SCOPE_OPTIONS = KEY_SCOPES.map((s) => ({ value: s, label: SCOPES[s].label, hint: SCOPES[s].hint }));
const EXPIRY_OPTIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "180", label: "180 days" },
  { value: "365", label: "1 year" },
];

/** What to paste into common MCP clients to reach `address` with `key`. */
export function mcpSetup(address: string, key: string, name: string) {
  const id =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "turnpanel";
  return {
    claudeCode: `claude mcp add --transport http ${id} ${address} --header "Authorization: Bearer ${key}"`,
    json: JSON.stringify(
      { mcpServers: { [id]: { url: address, headers: { Authorization: `Bearer ${key}` } } } },
      null,
      2,
    ),
  };
}

function McpSetup({ spaceId, spaceName, value }: { spaceId: string; spaceName: string; value: string }) {
  const setup = mcpSetup(mcpAddress(usePublicAddress().url, spaceId), value, `turnpanel-${spaceName}`);
  return (
    <div className="flex flex-col gap-3">
      <Labeled label="Claude Code" hint="Run this in a terminal.">
        <CopyField label="Claude Code command" value={setup.claudeCode} />
      </Labeled>
      <Labeled
        label="Other MCP clients"
        hint="Cursor, Claude Desktop and others that read an mcpServers file."
      >
        <CopyField label="MCP client configuration" value={setup.json} multiline />
      </Labeled>
    </div>
  );
}

export function CreateKeyDialog({
  open,
  onOpenChange,
  space,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Make a key for this one space, and show how to connect an MCP client to it. */
  space?: { id: string; name: string };
}) {
  // Inside a space's pages the outlet context is the space's, without the list; only the workspace form needs it.
  const spaces = useShellSpaces()?.spaces ?? [];
  const spaceId = space?.id;
  const client = useQueryClient();
  const create = useToolMutation("keys.create", {
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("keys.list", null) }),
  });
  const [name, setName] = useState("");
  const [scope, setScope] = useState<KeyScope>("read");
  const [days, setDays] = useState("90");
  const [picked, setPicked] = useState<string[]>([]);
  const regular = spaces.filter((s) => s.kind !== "super");
  const made = create.data;
  const chosen = spaceId ? [spaceId] : picked;
  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) create.reset();
      }}
      title={space ? `Create an MCP key for ${space.name}` : "Create an API key"}
    >
      {made ? (
        <div className="flex flex-col gap-4">
          <Callout tone="warning" title="Copy it now">
            This is the only time the key is shown.
          </Callout>
          <CopyField label="API key" value={made.value} />
          {space && <McpSetup spaceId={space.id} spaceName={space.name} value={made.value} />}
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate({ name, scope, spaceIds: chosen, expiresInDays: Number(days) });
          }}
        >
          <Labeled
            label="Name"
            hint={
              spaceId
                ? "What it is for, such as Claude Code on my laptop."
                : "What it is for, such as Laptop CLI."
            }
          >
            <input
              className={field}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={80}
            />
          </Labeled>
          <div className="grid gap-4 sm:grid-cols-2">
            <Labeled label="What it may do">
              <Select label="What it may do" value={scope} onValueChange={setScope} options={SCOPE_OPTIONS} />
            </Labeled>
            <Labeled label="Expires after">
              <Select label="Expires after" value={days} onValueChange={setDays} options={EXPIRY_OPTIONS} />
            </Labeled>
          </div>
          {!spaceId && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-ui font-medium text-ink-muted">Spaces it covers</legend>
              {regular.map((s) => (
                <Check
                  key={s.id}
                  label={s.name}
                  checked={picked.includes(s.id)}
                  onCheckedChange={(on) =>
                    setPicked((p) => (on ? [...p, s.id] : p.filter((x) => x !== s.id)))
                  }
                />
              ))}
            </fieldset>
          )}
          <Outcome error={create.error} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={create.isPending || chosen.length === 0}>
              {create.isPending ? "Creating" : "Create key"}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}

export function KeysPage() {
  const client = useQueryClient();
  const { spaces } = useShellSpaces();
  const keys = useTool("keys.list", {});
  const revoke = useToolMutation("keys.revoke", {
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("keys.list", null) }),
  });
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const name = (id: string) => spaces.find((s) => s.id === id)?.name ?? "a space";
  return (
    <Page
      title="Keys"
      description="Let the CLI and MCP clients act as you in chosen spaces."
      actions={
        <Button variant="primary" onClick={() => setCreating(true)}>
          Create key
        </Button>
      }
    >
      <Loaded
        query={keys}
        label="Loading keys"
        isEmpty={(d) => d.items.length === 0}
        empty={
          <EmptyState
            title="No API keys"
            action={
              <Button variant="neutral" onClick={() => setCreating(true)}>
                Create key
              </Button>
            }
          >
            A key lets a tool outside TurnPanel act as you, limited to the spaces you choose.
          </EmptyState>
        }
      >
        {(d) => (
          <ul aria-label="API keys" className="flex flex-col">
            {d.items.map((k) => (
              <ListRow
                key={k.id}
                title={k.name}
                detail={
                  <>
                    {k.spaceIds.map(name).join(", ")}
                    {" · "}
                    {k.expiresAt ? (
                      <>
                        Expires <Time iso={k.expiresAt} />
                      </>
                    ) : (
                      "Never expires"
                    )}
                    {" · "}
                    {k.lastUsedAt ? (
                      <>
                        Used <Time iso={k.lastUsedAt} />
                      </>
                    ) : (
                      "Never used"
                    )}
                  </>
                }
                trailing={
                  <>
                    <span className="font-mono text-micro text-ink-subtle max-sm:hidden">{k.start}</span>
                    <Chip>{SCOPES[k.scope].label}</Chip>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Revoke ${k.name}`}
                      onClick={() => setRevoking({ id: k.id, name: k.name })}
                    >
                      Revoke
                    </Button>
                  </>
                }
              />
            ))}
          </ul>
        )}
      </Loaded>
      <CreateKeyDialog open={creating} onOpenChange={setCreating} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? "this key"}?`}
        confirmLabel="Revoke key"
        danger
        pending={revoke.isPending}
        error={revoke.error}
        onConfirm={() =>
          revoking && revoke.mutate({ keyId: revoking.id }, { onSuccess: () => setRevoking(null) })
        }
      >
        <p>Anything using it stops working at once.</p>
      </ConfirmDialog>
    </Page>
  );
}
