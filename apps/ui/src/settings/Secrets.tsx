import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { usePublicAddress } from "../api/public-address";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { relativeTime } from "../design/format";
import {
  Check,
  Chip,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Group,
  Labeled,
  ListRow,
  Loaded,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
} from "../design/kit";
import { Time } from "../design/time";
import { CopyShell, SpaceChoices, toggle, useCopyTargets } from "../integrations/CopyDialog";
import { LinkSpaceDialog } from "../integrations/LinkSpaceDialog";
import { useSpace } from "../spaces/SpaceLayout";
import { CreateKeyDialog, mcpAddress, SCOPES } from "../workspace/Keys";

type Binding = ToolInput<"secrets.set">["binding"];
type Mode = Binding["mode"];

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: "env", label: "Environment variable", hint: "Given to programs as a variable." },
  { value: "proxy", label: "Request header", hint: "Added to requests to chosen hosts." },
  { value: "file", label: "File", hint: "Written to a path inside the space." },
  { value: "broker", label: "Held by TurnPanel", hint: "Never given out; tools use it for you." },
];

const MODE_CHIP: Record<Mode, string> = {
  proxy: "Header",
  env: "Variable",
  file: "File",
  broker: "Held",
};

/** Where the value goes, in a few words: the hosts, the variable name or the path. */
export function bindingTarget(b: Binding): string {
  switch (b.mode) {
    case "proxy":
      return b.hosts.join(", ");
    case "env":
      return b.env;
    case "file":
      return b.path;
    case "broker":
      return "Not given to jobs";
  }
}

type Secret = ToolOutput<"secrets.list">["items"][number];
type Apply = "header" | "placeholder";

const MODE_NOTES: Record<Mode, string> = {
  proxy:
    "TurnPanel adds the value to requests to the hosts you list, so it never enters the space. Tools that pin certificates can't be reached this way; use a variable for those.",
  env: "Programs the job starts can read it, and so can any code running in the space.",
  file: "Written for the job's programs only, readable by the job owner's user, and removed when they end.",
  broker: "Used by TurnPanel's own tools on your behalf. No program in the space can read it.",
};

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const ENV = /^[A-Z_][A-Z0-9_]*$/;

interface Errors {
  name?: string;
  value?: string;
  detail?: string;
  apply?: string;
}

function NewSecret({
  spaceId,
  open,
  onOpenChange,
  replacing,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** Set to give an existing secret a new value; name, owner and delivery stay. */
  replacing?: Secret | null;
}) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const set = useToolMutation("secrets.set", { space: spaceId });
  const canSpace = can("secrets.set", "space");
  const [name, setName] = useState("");
  const [chosenOwner, setOwner] = useState<"space" | "person" | null>(null);
  const owner = chosenOwner ?? (canSpace ? "space" : "person");
  const [value, setValue] = useState("");
  const [mode, setMode] = useState<Mode>("env");
  const [detail, setDetail] = useState("");
  const [apply, setApply] = useState<Apply>("header");
  const [headerName, setHeaderName] = useState("Authorization");
  const [template, setTemplate] = useState("Bearer {value}");
  const [errors, setErrors] = useState<Errors>({});

  const [detailEnv, setPlaceholder] = useState("");
  const hosts = detail.split(/[\s,]+/).filter(Boolean);
  const binding = (): Binding => {
    if (mode === "proxy") {
      const head = { mode, hosts: hosts as [string, ...string[]] } as const;
      return apply === "header"
        ? { ...head, header: { name: headerName.trim(), template } }
        : { ...head, placeholderEnv: detailEnv.trim() };
    }
    if (mode === "env") return { mode, env: detail.trim() };
    if (mode === "file") return { mode, path: detail.trim() };
    return { mode };
  };
  const validate = (): Errors => {
    const e: Errors = {};
    if (replacing) {
      if (!value) e.value = "Enter the new value.";
      return e;
    }
    if (!NAME.test(name)) e.name = "Use letters, digits, _, . and -, starting with a letter or _.";
    if (!value) e.value = "Enter the value to store.";
    if (mode === "proxy" && hosts.length === 0) e.detail = "Add at least one host, such as api.example.org.";
    if (mode === "proxy" && apply === "header" && (!headerName.trim() || !template.includes("{value}")))
      e.apply = "Name the header and keep {value} in its template.";
    if (mode === "proxy" && apply === "placeholder" && !ENV.test(detailEnv.trim()))
      e.apply = "Name the variable the program reads, such as API_KEY.";
    if (mode === "env" && !ENV.test(detail.trim()))
      e.detail = "Use capital letters, digits and _, such as API_TOKEN.";
    if (mode === "file" && !detail.trim().startsWith("/"))
      e.detail = "Start with a slash, such as /home/user/.token.";
    return e;
  };
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      // The value leaves this form with it; it can't be read back.
      setValue("");
      setName("");
      setDetail("");
      setPlaceholder("");
      setErrors({});
      set.reset();
    }
  };
  const detailLabel = mode === "proxy" ? "Hosts" : mode === "env" ? "Variable name" : "File path";
  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title={replacing ? `Replace ${replacing.name}` : "Add a secret"}
    >
      <form
        className="flex flex-col gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          const found = validate();
          setErrors(found);
          if (Object.keys(found).length > 0) return;
          set.mutate(
            replacing
              ? { name: replacing.name, owner: replacing.owner, value, binding: replacing.binding }
              : { name, owner, value, binding: binding() },
            {
              onSuccess: () => {
                void client.invalidateQueries({ queryKey: toolKey("secrets.list", spaceId) });
                close(false);
              },
            },
          );
        }}
      >
        {replacing ? (
          <p className="text-ui text-ink-muted">
            The new value is delivered the same way ({MODE_CHIP[replacing.binding.mode].toLowerCase()}, to{" "}
            {bindingTarget(replacing.binding)}). The old one stops working at once.
          </p>
        ) : (
          <Labeled label="Name" error={errors.name}>
            <input
              className={`${field} font-mono`}
              value={name}
              autoComplete="off"
              onChange={(e) => setName(e.target.value)}
            />
          </Labeled>
        )}
        <Labeled label="Value" hint="Write-only: once saved it can't be shown again." error={errors.value}>
          <input
            className={field}
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </Labeled>
        {replacing ? null : (
          <>
            <Labeled
              label="Whose"
              hint="A space secret is for everyone's jobs here. A personal one is yours alone."
            >
              <Select
                label="Whose"
                value={owner}
                onValueChange={setOwner}
                options={[
                  ...(canSpace ? [{ value: "space" as const, label: "This space" }] : []),
                  { value: "person" as const, label: "Me" },
                ]}
              />
            </Labeled>
            <Labeled label="Delivery">
              <Select label="Delivery" value={mode} onValueChange={setMode} options={MODES} />
            </Labeled>
            {mode === "proxy" ? (
              <Labeled label="How it is applied">
                <Select
                  label="How it is applied"
                  value={apply}
                  onValueChange={setApply}
                  options={[
                    { value: "header", label: "Set a header", hint: "Replaces the header on each request." },
                    {
                      value: "placeholder",
                      label: "Placeholder variable",
                      hint: "The program gets a stand-in that is swapped on the way out.",
                    },
                  ]}
                />
              </Labeled>
            ) : null}
            {mode !== "broker" ? (
              <Labeled
                label={detailLabel}
                error={errors.detail}
                hint={
                  mode === "proxy" ? "Separate hosts with commas. The value goes only to these." : undefined
                }
              >
                <input
                  className={`${field} font-mono`}
                  value={detail}
                  autoComplete="off"
                  onChange={(e) => setDetail(e.target.value)}
                />
              </Labeled>
            ) : null}
            {mode === "proxy" && apply === "header" ? (
              <div className="grid gap-2 sm:grid-cols-2">
                <Labeled label="Header" error={errors.apply}>
                  <input
                    className={`${field} font-mono`}
                    value={headerName}
                    autoComplete="off"
                    onChange={(e) => setHeaderName(e.target.value)}
                  />
                </Labeled>
                <Labeled label="Template" hint="{value} becomes the secret.">
                  <input
                    className={`${field} font-mono`}
                    value={template}
                    autoComplete="off"
                    onChange={(e) => setTemplate(e.target.value)}
                  />
                </Labeled>
              </div>
            ) : null}
            {mode === "proxy" && apply === "placeholder" ? (
              <Labeled
                label="Variable the program reads"
                error={errors.apply}
                hint="It gets a stand-in value. Sent to any other host, the stand-in is blocked and logged."
              >
                <input
                  className={`${field} font-mono`}
                  value={detailEnv}
                  autoComplete="off"
                  onChange={(e) => setPlaceholder(e.target.value.toUpperCase())}
                />
              </Labeled>
            ) : null}
            <p className="text-micro text-ink-subtle">{MODE_NOTES[mode]}</p>
          </>
        )}
        <Outcome error={set.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={set.isPending}>
            {replacing ? "Replace value" : "Save secret"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/** Copies the space's shared secrets to other spaces the person administers (secrets.md section 3). */
function CopySecretsDialog({
  open,
  onOpenChange,
  space,
  secrets,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  space: Pick<Space, "id" | "name">;
  secrets: Secret[];
}) {
  const client = useQueryClient();
  const { spaces, items } = useCopyTargets(space.id, open);
  const [ids, setIds] = useState<string[]>([]);
  const [to, setTo] = useState<string[]>([]);
  const [replace, setReplace] = useState(false);
  const copy = useToolMutation("secrets.copy", {
    space: space.id,
    onSuccess: () => {
      for (const id of to) void client.invalidateQueries({ queryKey: toolKey("secrets.list", id) });
    },
  });
  return (
    <CopyShell
      open={open}
      onOpenChange={onOpenChange}
      title="Copy to other spaces"
      intro="Values are copied on the server and never shown. Each keeps its name and how jobs receive it."
      extra={
        <Check
          label="Replace a secret with the same name"
          hint="Without this, a name the other space already uses is skipped."
          checked={replace}
          onCheckedChange={setReplace}
        />
      }
      error={copy.error}
      pending={copy.isPending}
      canCopy={ids.length > 0 && to.length > 0}
      results={copy.data?.results ?? null}
      spaceName={(id) => items.find((x) => x.id === id)?.name ?? id}
      onCopy={() => copy.mutate({ secretIds: ids, toSpaces: to, replace })}
      onClosed={() => {
        copy.reset();
        setIds([]);
        setTo([]);
        setReplace(false);
      }}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-ui font-medium text-ink-muted">Secrets</legend>
        {secrets.map((x) => (
          <Check
            key={x.id}
            label={<span className="font-mono">{x.name}</span>}
            checked={ids.includes(x.id)}
            onCheckedChange={(on) => setIds(toggle(ids, x.id, on))}
          />
        ))}
      </fieldset>
      <SpaceChoices spaces={spaces} items={items} picked={to} onChange={setTo} />
    </CopyShell>
  );
}

function Secrets({ spaceId }: { spaceId: string }) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const secrets = useTool("secrets.list", {}, { space: spaceId });
  const del = useToolMutation("secrets.delete", {
    space: spaceId,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("secrets.list", spaceId) }),
  });
  const [adding, setAdding] = useState(false);
  const [copying, setCopying] = useState(false);
  const [filter, setFilter] = useState("");
  const [replacing, setReplacing] = useState<Secret | null>(null);
  const [removing, setRemoving] = useState<{
    id: string;
    name: string;
    owner: "space" | "person" | "person_workspace";
  } | null>(null);
  const add = (
    <Button variant="primary" onClick={() => setAdding(true)}>
      Add a secret
    </Button>
  );
  const copyable = (secrets.data?.items ?? []).filter(
    (x) => x.owner === "space" && !x.name.startsWith("integration."),
  );
  const mayCopy = copyable.length > 0 && can("secrets.copy", "space");
  return (
    <Group
      title="Secrets"
      note="Keys and passwords for jobs. Values are write-only."
      actions={
        secrets.data && secrets.data.items.length > 0 ? (
          <span className="flex items-center gap-2">
            {mayCopy ? (
              <Button variant="neutral" onClick={() => setCopying(true)}>
                Copy to other spaces
              </Button>
            ) : null}
            {add}
          </span>
        ) : undefined
      }
    >
      <Loaded
        query={secrets}
        label="Loading secrets"
        empty={
          <EmptyState title="No secrets yet" action={add}>
            Store a key once and choose how jobs receive it.
          </EmptyState>
        }
        isEmpty={(d) => d.items.length === 0}
      >
        {(d) => {
          const q = filter.trim().toLowerCase();
          const shown = d.items.filter(
            (s) =>
              !q || s.name.toLowerCase().includes(q) || bindingTarget(s.binding).toLowerCase().includes(q),
          );
          const groups = [
            { id: "space", title: "Shared with the space", items: shown.filter((s) => s.owner === "space") },
            { id: "person", title: "Yours in this space", items: shown.filter((s) => s.owner === "person") },
            {
              id: "person_workspace",
              title: "Yours in every space",
              items: shown.filter((s) => s.owner === "person_workspace"),
            },
          ].filter((g) => g.items.length > 0);
          return (
            <div className="flex flex-col gap-4">
              {d.items.length > 6 ? (
                <input
                  aria-label="Filter secrets"
                  className={field}
                  placeholder="Filter by name or host"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              ) : null}
              {groups.length === 0 ? <p className="text-ui text-ink-muted">No secret matches.</p> : null}
              {groups.map((g) => (
                <div key={g.id} className="flex flex-col gap-1">
                  {groups.length > 1 || g.id !== "space" ? (
                    <h3 className="text-micro font-semibold uppercase tracking-wide text-ink-subtle">
                      {g.title}
                    </h3>
                  ) : null}
                  <ul aria-label={g.title} className="flex flex-col gap-1">
                    {g.items.map((s) => {
                      const target = bindingTarget(s.binding);
                      return (
                        <ListRow
                          key={s.id}
                          title={<span className="font-mono">{s.name}</span>}
                          detail={`${target === s.name ? "" : `${target} \u00b7 `}${s.owner === "space" ? "Space" : s.owner === "person_workspace" ? "Yours, every space" : "Yours"} \u00b7 set ${relativeTime(s.updatedAt)}`}
                          trailing={
                            <>
                              <span className="max-sm:hidden" title="Last used">
                                <Time iso={s.lastUsedAt} />
                              </span>
                              <Chip>{MODE_CHIP[s.binding.mode]}</Chip>
                              {can("secrets.set", s.owner === "space" ? "space" : "person") ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  aria-label={`Replace ${s.name}`}
                                  onClick={() => setReplacing(s)}
                                >
                                  Replace
                                </Button>
                              ) : null}
                              {can("secrets.delete", s.owner === "space" ? "space" : "person") ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setRemoving({ id: s.id, name: s.name, owner: s.owner })}
                                >
                                  Delete
                                </Button>
                              ) : null}
                            </>
                          }
                        />
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          );
        }}
      </Loaded>
      <NewSecret spaceId={spaceId} open={adding} onOpenChange={setAdding} />
      <CopySecretsDialog open={copying} onOpenChange={setCopying} space={space} secrets={copyable} />
      <NewSecret
        key={replacing?.id ?? "none"}
        spaceId={spaceId}
        open={replacing !== null}
        onOpenChange={(o) => !o && setReplacing(null)}
        replacing={replacing}
      />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Delete ${removing?.name ?? "this secret"}?`}
        confirmLabel="Delete secret"
        danger
        pending={del.isPending}
        error={del.error}
        onConfirm={() =>
          removing &&
          del.mutate({ secretId: removing.id, owner: removing.owner }, { onSuccess: () => setRemoving(null) })
        }
      >
        <p>Anything using it stops working at once.</p>
      </ConfirmDialog>
    </Group>
  );
}

function Variables({ spaceId }: { spaceId: string }) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const vars = useTool("env.list", {}, { space: spaceId });
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("env.list", spaceId) });
  const set = useToolMutation("env.set", { space: spaceId, onSuccess: refresh });
  const del = useToolMutation("env.delete", { space: spaceId, onSuccess: refresh });
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [chosenOwner, setOwner] = useState<"space" | "person" | null>(null);
  const owner = chosenOwner ?? (can("env.set", "space") ? "space" : "person");
  const [nameError, setNameError] = useState<string | null>(null);
  return (
    <Group
      title="Environment variables"
      note="Plain values anyone in the space can read. Use a secret for keys and passwords."
    >
      <Loaded
        query={vars}
        label="Loading variables"
        empty="No variables yet."
        isEmpty={(d) => d.items.length === 0}
      >
        {(d) => (
          <ul className="flex flex-col gap-1">
            {d.items.map((v) => (
              <ListRow
                key={`${v.owner}-${v.name}`}
                title={<span className="font-mono">{v.name}</span>}
                detail={<span className="font-mono">{v.value}</span>}
                trailing={
                  <>
                    <Chip>{v.owner === "space" ? "Space" : "Yours"}</Chip>
                    {can("env.delete", v.owner) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => del.mutate({ name: v.name, owner: v.owner })}
                      >
                        Delete
                      </Button>
                    ) : null}
                  </>
                }
              />
            ))}
          </ul>
        )}
      </Loaded>
      <form
        className="grid gap-2 sm:grid-cols-[1fr_1fr_8rem_auto] sm:items-start"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return setNameError("Enter a name.");
          set.mutate(
            { name, value, owner },
            {
              onSuccess: () => {
                setName("");
                setValue("");
              },
            },
          );
        }}
      >
        <div className="flex flex-col gap-1">
          <input
            aria-label="Variable name"
            className={`${field} font-mono`}
            placeholder="NAME"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
          />
          {nameError ? (
            <span role="alert" className="text-micro text-error-ink">
              {nameError}
            </span>
          ) : null}
        </div>
        <input
          aria-label="Variable value"
          className={`${field} font-mono`}
          placeholder="value"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Select
          label="Whose variable"
          value={owner}
          onValueChange={setOwner}
          options={[
            ...(can("env.set", "space") ? [{ value: "space" as const, label: "Space" }] : []),
            { value: "person" as const, label: "Mine" },
          ]}
        />
        <Button type="submit" variant="neutral" disabled={set.isPending}>
          Save
        </Button>
      </form>
      <Outcome error={set.error ?? del.error} />
    </Group>
  );
}

function Access({ space }: { space: Space }) {
  const spaceId = space.id;
  const can = useCan(space);
  const client = useQueryClient();
  const keys = useTool("keys.list", {});
  const revoke = useToolMutation("keys.revoke", {
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("keys.list", null) }),
  });
  const address = mcpAddress(usePublicAddress().url, spaceId);
  const mine = (keys.data?.items ?? []).filter((k) => k.spaceIds.includes(spaceId));
  const [copied, setCopied] = useState<boolean | null>(null);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);
  const [giving, setGiving] = useState(false);
  return (
    <Group
      title="MCP access"
      note="Connect Claude Code, Cursor or any MCP client to this space with an API key. The client acts as you, only in the spaces its key covers."
      actions={
        <div className="flex flex-wrap gap-2">
          {can("integrations.linkSpace", "space") ? (
            <Button variant="neutral" size="sm" onClick={() => setGiving(true)}>
              Give another space access
            </Button>
          ) : null}
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            Create MCP key
          </Button>
        </div>
      }
    >
      <SettingsList label="MCP address">
        <SettingRow
          label="MCP address"
          hint={
            <span className="block truncate font-mono" title={address}>
              {address}
            </span>
          }
        >
          <Button
            size="sm"
            variant="neutral"
            onClick={() =>
              void writeClipboard(address).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            Copy
          </Button>
        </SettingRow>
      </SettingsList>
      <Outcome
        error={copied === false ? new Error("Couldn't copy. Select the address and copy it.") : null}
        done={copied ? "Copied." : undefined}
      />
      <Loaded
        query={keys}
        label="Loading keys"
        isEmpty={() => mine.length === 0}
        empty={
          <EmptyState
            title="No keys for this space"
            action={
              <Button variant="neutral" onClick={() => setCreating(true)}>
                Create MCP key
              </Button>
            }
          >
            Create a key, then paste the command or configuration it shows into your MCP client.
          </EmptyState>
        }
      >
        {() => (
          <ul aria-label="Keys that cover this space" className="flex flex-col">
            {mine.map((k) => (
              <ListRow
                key={k.id}
                title={k.name}
                detail={
                  <>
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
                    {k.spaceIds.length > 1 ? ` · Covers ${k.spaceIds.length} spaces` : ""}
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
      <CreateKeyDialog open={creating} onOpenChange={setCreating} space={space} />
      <LinkSpaceDialog open={giving} onOpenChange={setGiving} space={space} direction="give" />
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
        <p>Anything using it stops working at once, in every space it covers.</p>
      </ConfirmDialog>
    </Group>
  );
}

export function KeysSettings() {
  const space = useSpace();
  return (
    <>
      <Secrets spaceId={space.id} />
      <Variables spaceId={space.id} />
      <Access space={space} />
    </>
  );
}
