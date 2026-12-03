import { useQueryClient } from "@tanstack/react-query";
import { accountTools } from "@turnpanel/api";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import {
  Callout,
  Check,
  Group,
  ListRow,
  Loaded,
  Outcome,
  RadioGroup,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";
import { ConnectFlow } from "../workspace/Account";

const PROVIDER_NOTES: Record<string, string> = {
  turnpanel:
    "Optional enhanced search, included with your TurnPanel account's daily allowance. No key needed.",
  "byok:brave": "Brave Search with your API key. Searches are billed by Brave to that key.",
  "byok:tavily": "Tavily with your API key. It can also return a short answer.",
  "byok:exa": "Exa with your API key.",
  "byok:searxng": "Your own SearXNG instance. Enter its address instead of a key.",
  "byok:gemini": "Gemini with Google Search grounding, using your Gemini API key.",
  none: "Jobs use each harness's built-in search where supported. No setup or API key needed.",
};
type SearchSettings = import("../api/tools").ToolOutput<"web.settings.get">;
function providerLabel(d: SearchSettings, id: string): string {
  if (id === "none") return "Harness built-in";
  if (id === "turnpanel") return "TurnPanel search";
  return d.providers.find((p) => p.id === id || p.id === `byok:${id}`)?.label ?? id;
}
function SearchChoice({
  value,
  onChange,
  settings: d,
  disabled = false,
  inherit = false,
  personal = false,
  hasCredential = false,
}: {
  value: string;
  onChange: (value: string) => void;
  settings: SearchSettings;
  disabled?: boolean;
  inherit?: boolean;
  personal?: boolean;
  hasCredential?: boolean;
}) {
  const own = value.startsWith("byok:");
  return (
    <div className="flex flex-col gap-3">
      <RadioGroup
        label="Search choice"
        value={own ? "byok" : value}
        disabled={disabled}
        onValueChange={(v) => onChange(v === "byok" ? "byok:brave" : v)}
        options={[
          ...(inherit
            ? [
                {
                  value: "default",
                  label: `${personal ? "Use your default for spaces" : "Use your organization's setting"}: ${providerLabel(d, d.workspace.provider)}`,
                  hint: "This space follows the default choice.",
                },
              ]
            : []),
          {
            value: "none",
            label: "Harness built-in",
            hint:
              d.turnpanel.reason === "air_gap"
                ? "Off in air-gapped mode."
                : "Ready where supported. Claude Code, Codex and others search automatically. No setup.",
          },
          {
            value: "turnpanel",
            label: "TurnPanel search (recommended)",
            hint: `${d.turnpanel.available ? "Ready" : d.turnpanel.reason === "not_connected" || d.turnpanel.reason === "reconnect_needed" ? "Needs sign-in" : "Unavailable"}. Optional, more accurate search on your account's daily allowance. No key needed.`,
          },
          {
            value: "byok",
            label: "Your own provider",
            hint: `${own ? (hasCredential ? "Ready. " : "Key missing. ") : "Optional. "}Brave Search, Tavily, Exa or Gemini with your API key, or a SearXNG address.`,
          },
        ]}
      />
      {own ? (
        <Select
          label="Your search provider"
          value={value}
          disabled={disabled}
          onValueChange={onChange}
          options={d.providers
            .filter((p) => p.id.startsWith("byok:"))
            .map((p) => ({
              value: p.id,
              label: p.label,
            }))}
        />
      ) : null}
    </div>
  );
}
function SearchConnection({ settings: d }: { settings: SearchSettings }) {
  const can = useCan(useSpace());
  const client = useQueryClient();
  if (d.turnpanel.available) return null;
  const reason = d.turnpanel.reason;
  const connect = reason === "not_connected" || reason === "reconnect_needed";
  const explanation =
    reason === "addon_missing"
      ? accountTools.ADDON_MISSING
      : reason === "air_gap"
        ? "External search is off in air-gapped mode, including harness search."
        : reason === "unreachable"
          ? "The account service can't be reached. Check the connection and try again."
          : connect
            ? "Connect your TurnPanel account to get more accurate results. No API key needed."
            : "Check your TurnPanel account's search availability in Settings, TurnPanel account.";
  return (
    <div className="flex flex-col gap-2">
      <Callout tone="info">
        {reason === "air_gap" ? (
          explanation
        ) : (
          <>
            {d.effective.provider === "none"
              ? "TurnPanel search isn't connected, so jobs use each harness's built-in search where supported."
              : "TurnPanel search isn't connected. Jobs use your selected provider."}{" "}
            {explanation}
          </>
        )}
      </Callout>
      {connect ? (
        can("account.connect") ? (
          <ConnectFlow
            onConnected={() =>
              void client.invalidateQueries({
                queryKey: ["tool", "web.settings.get"],
              })
            }
          />
        ) : (
          <p className="text-micro text-ink-muted">
            Ask an organization admin to connect a TurnPanel account.
          </p>
        )
      ) : null}
    </div>
  );
}

/** Runs one real search with the provider in use, so a wrong key shows up here and not in the middle of a job. */
function TestSearch({ spaceId }: { spaceId: string }) {
  const [query, setQuery] = useState("example.org");
  const search = useToolMutation("web.search", {
    space: spaceId,
  });
  const settings = useTool(
    "web.settings.get",
    {},
    {
      space: spaceId,
    },
  );
  if (!settings.data || settings.data.effective.provider === "none") return null;
  const run = () => {
    if (query.trim())
      search.mutate({
        query: query.trim(),
        recency: "any",
        max: 3,
      });
  };
  return (
    <Group title="Test search" note="Runs one search with the provider in use, as a job would.">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
      >
        <input
          aria-label="Test query"
          className={`${field} !bg-sheet`}
          value={query}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button type="submit" disabled={search.isPending || !query.trim()}>
          {search.isPending ? "Searching" : "Search"}
        </Button>
      </form>
      <Outcome error={search.error} />
      {search.data ? (
        <div className="flex flex-col gap-2">
          <p role="status" className="text-micro text-ink-subtle">
            {search.data.results.length === 0
              ? "The provider answered with no results."
              : `${search.data.results.length} result${search.data.results.length === 1 ? "" : "s"} from ${search.data.provider}.`}
          </p>
          {search.data.answer ? (
            <p className="rounded-md bg-well px-4 py-3 text-ui">{search.data.answer}</p>
          ) : null}
          {search.data.results.length > 0 ? (
            <ul aria-label="Test results" className="flex flex-col gap-1">
              {search.data.results.map((r) => (
                <ListRow key={r.url} title={r.title} detail={r.url} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Group>
  );
}

/** The workspace's own choice, and which spaces may use it (web.md §2). Workspace admins only. */
function WorkspaceDefault() {
  const client = useQueryClient();
  const settings = useTool(
    "web.settings.get",
    {},
    {
      space: useSpace().id,
    },
  );
  const spaces = useTool("spaces.list", {}, {});
  const save = useToolMutation("web.defaults.set", {
    onSuccess: () =>
      void client.invalidateQueries({
        queryKey: ["tool", "web.settings.get"],
      }),
  });
  const [choice, setChoice] = useState<string | null>(null);
  const [credential, setCredential] = useState("");
  const [only, setOnly] = useState<string[] | "all" | null>(null);
  return (
    <Group
      title={"Organization default"}
      note="What spaces use unless a different choice is saved for that space."
    >
      <Loaded
        query={settings}
        label="Loading organization search settings"
        skeleton={<SettingsSkeleton label="Loading organization search settings" rows={2} />}
      >
        {(d) => {
          const provider = choice ?? d.workspace.provider;
          const allowed = only ?? d.workspace.allowedSpaces;
          const needsKey = provider.startsWith("byok:");
          const dirty =
            provider !== d.workspace.provider ||
            credential !== "" ||
            JSON.stringify(allowed) !== JSON.stringify(d.workspace.allowedSpaces);
          const regular = (spaces.data?.items ?? []).filter((x) => x.kind !== "super");
          return (
            <div className="flex flex-col gap-3">
              <SettingsList label="Organization search">
                <SettingRow label="Provider" hint={PROVIDER_NOTES[provider]}>
                  <SearchChoice
                    value={provider}
                    onChange={(v) => {
                      setChoice(v);
                      setCredential("");
                    }}
                    settings={d}
                    hasCredential={
                      Boolean(credential) || (provider === d.workspace.provider && d.workspace.hasCredential)
                    }
                  />
                </SettingRow>
                {needsKey ? (
                  <SettingRow
                    label={provider === "byok:searxng" ? "SearXNG address" : "API key"}
                    hint={
                      d.workspace.hasCredential && provider === d.workspace.provider
                        ? "One is saved. Enter a new one to replace it."
                        : "Write-only. It can't be shown again."
                    }
                    htmlFor="web-default-credential"
                  >
                    <input
                      id="web-default-credential"
                      className={`${field} !bg-sheet sm:w-56`}
                      type="password"
                      autoComplete="off"
                      value={credential}
                      onChange={(e) => setCredential(e.target.value)}
                    />
                  </SettingRow>
                ) : null}
              </SettingsList>
              {provider !== "none" ? (
                <div className="flex flex-col gap-2">
                  <RadioGroup
                    label="Spaces that may use the organization search"
                    value={allowed === "all" ? "all" : "some"}
                    onValueChange={(v) => setOnly(v === "all" ? "all" : [])}
                    options={[
                      {
                        value: "all",
                        label: "Every space",
                        hint: "Including spaces made later.",
                      },
                      {
                        value: "some",
                        label: "Chosen spaces",
                        hint: "Only the ones you tick.",
                      },
                    ]}
                  />
                  {allowed !== "all" ? (
                    <div className="flex flex-col gap-2 rounded-md bg-well p-3">
                      {regular.map((x) => (
                        <Check
                          key={x.id}
                          label={x.name}
                          checked={allowed.includes(x.id)}
                          onCheckedChange={(on) =>
                            setOnly(on ? [...allowed, x.id] : allowed.filter((id) => id !== x.id))
                          }
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="flex items-center gap-2">
                <Button
                  variant="primary"
                  disabled={save.isPending || !dirty}
                  onClick={() =>
                    save.mutate(
                      {
                        provider,
                        allowedSpaces: allowed,
                        ...(needsKey && credential
                          ? {
                              credential,
                            }
                          : {}),
                      },
                      {
                        onSuccess: () => {
                          setChoice(null);
                          setCredential("");
                          setOnly(null);
                        },
                      },
                    )
                  }
                >
                  {save.isPending ? "Saving" : dirty ? "Save changes" : "Saved"}
                </Button>
                {dirty ? (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setChoice(null);
                      setCredential("");
                      setOnly(null);
                    }}
                  >
                    Discard
                  </Button>
                ) : null}
              </div>
              <Outcome
                error={save.error}
                done={dirty ? "Unsaved changes." : save.isSuccess ? "Saved." : undefined}
              />
            </div>
          );
        }}
      </Loaded>
    </Group>
  );
}

/** The web search provider this space uses, or the workspace's (web.md §2). Credentials are write-only. */
function SpaceProvider() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const settings = useTool(
    "web.settings.get",
    {},
    {
      space: space.id,
    },
  );
  const set = useToolMutation("web.settings.set", {
    space: space.id,
    onSuccess: () =>
      void client.invalidateQueries({
        queryKey: toolKey("web.settings.get", space.id),
      }),
  });
  const [choice, setChoice] = useState<string | null>(null);
  const [credential, setCredential] = useState("");
  const mayEdit = can("web.settings.set");
  return (
    <Group
      title="Web search"
      note="Jobs can search without an API key. Choose an optional enhanced provider below."
    >
      <Loaded
        query={settings}
        label="Loading search settings"
        skeleton={<SettingsSkeleton label="Loading search settings" rows={2} />}
      >
        {(d) => {
          const saved = d.space ? d.space.provider : "default";
          const current = choice ?? saved;
          const needsKey = current.startsWith("byok:");
          const dirty = current !== saved || credential !== "";
          const keyLabel = current === "byok:searxng" ? "SearXNG address" : "API key";
          return (
            <div className="flex flex-col gap-3">
              <SettingsList label="Search provider">
                <SettingRow
                  label="Provider"
                  hint={
                    d.turnpanel.reason === "air_gap"
                      ? "External search is off in air-gapped mode."
                      : `In use: ${providerLabel(d, d.effective.provider)}. ${d.effective.provider === "none" ? PROVIDER_NOTES.none : d.effective.provider === "turnpanel" ? "No key needed." : "Using the saved provider."}`
                  }
                >
                  <SearchChoice
                    value={current}
                    onChange={(v) => {
                      setChoice(v);
                      setCredential("");
                    }}
                    settings={d}
                    disabled={!mayEdit}
                    hasCredential={
                      Boolean(credential) || (current === saved && Boolean(d.space?.hasCredential))
                    }
                    inherit
                    personal={false}
                  />
                </SettingRow>
                {needsKey ? (
                  <SettingRow
                    label={keyLabel}
                    hint={
                      d.space?.hasCredential && current === saved
                        ? "One is saved. Enter a new one to replace it."
                        : "Write-only. It can't be shown again."
                    }
                    htmlFor="web-credential"
                  >
                    <input
                      id="web-credential"
                      className={`${field} !bg-sheet sm:w-56`}
                      type="password"
                      autoComplete="off"
                      value={credential}
                      readOnly={!mayEdit}
                      onChange={(e) => setCredential(e.target.value)}
                    />
                  </SettingRow>
                ) : null}
              </SettingsList>
              <SearchConnection settings={d} />
              {needsKey ? (
                <p className="text-micro text-ink-muted">
                  {credential || (d.space?.hasCredential && current === saved)
                    ? "Ready to save"
                    : "Key missing: enter a key, or choose harness built-in without one."}
                </p>
              ) : null}
              <p className="text-micro text-ink-subtle">
                {d.turnpanel.reason === "air_gap"
                  ? "External search is off. Otherwise, search sends the query outside your machine to "
                  : "Search sends the query outside your machine to "}
                {(current === "default" ? d.effective.provider : current) === "none"
                  ? "your harness's search service, where supported"
                  : (current === "default" ? d.effective.provider : current) === "turnpanel"
                    ? "TurnPanel search"
                    : needsKey
                      ? "your chosen provider"
                      : "the service selected above"}
                .
              </p>
              {mayEdit ? (
                <div className="flex items-center gap-2">
                  <Button
                    variant="primary"
                    disabled={set.isPending || !dirty}
                    onClick={() =>
                      set.mutate(
                        {
                          provider: current,
                          ...(needsKey && credential
                            ? {
                                credential,
                              }
                            : {}),
                        } as never,
                        {
                          onSuccess: () => setCredential(""),
                        },
                      )
                    }
                  >
                    {set.isPending ? "Saving" : dirty ? "Save changes" : "Saved"}
                  </Button>
                  {dirty ? (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setChoice(null);
                        setCredential("");
                      }}
                    >
                      Discard
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <Outcome
                error={set.error}
                done={dirty ? "Unsaved changes." : set.isSuccess ? "Saved." : undefined}
              />
            </div>
          );
        }}
      </Loaded>
    </Group>
  );
}
export function WebSearchSettings() {
  const space = useSpace();
  const can = useCan(space);
  return (
    <>
      <SpaceProvider />
      <TestSearch spaceId={space.id} />
      {can("web.defaults.set") ? <WorkspaceDefault /> : null}
    </>
  );
}
