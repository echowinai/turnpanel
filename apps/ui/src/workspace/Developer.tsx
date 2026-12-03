import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useApi, useTool } from "../api/hooks";
import { type ToolName, uiTools } from "../api/tools";
import { Button, field } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { Group, SettingRow, SettingsList, Switch } from "../design/kit";
import { toast } from "../design/toast";
import { useServerBuild } from "../developer/build";
import { setDeveloperMode } from "../developer/mode";
import { requestWalkthrough } from "../setup/tour";
import { shellInfo } from "../shell/desktop";
import { BELOW_MD } from "../shell/frame-layout";
import { useMedia } from "../shell/persist";
import { settingsPath } from "../spaces/workspace-pages";

/**/

/** The browser storage the setup wizard, the getting-started checklist keep, to forget on request. */
const FORGET_KEYS = [
  "turnpanel.setup.steps",
  "turnpanel.setup.agents",
  "turnpanel.checklist.dismissed",
  "turnpanel.checklist.health",
];
function OnboardingGroup() {
  return (
    <Group title="Onboarding" note="Replay the Server Edition setup without resetting saved settings.">
      <Link to="/setup?replay=1">Replay setup</Link>
    </Group>
  );
}
function ImportGroup() {
  const detect = useTool("import.detect", {});
  return (
    <Group
      title="Bring over v1"
      note="Imports TurnPanel v1 from this machine. It shows where it looked and what would come over before anything starts, takes v1's folders by hand when they are somewhere else, and never changes v1's files."
    >
      <Link
        to="/settings/developer/import-v1"
        className="inline-flex h-10 items-center self-start rounded-sm bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] px-4 text-ui font-medium text-splash-ink hover:brightness-[.96]"
      >
        {detect.data?.alreadyImported ? "Open the v1 import report" : "Open the v1 import"}
      </Link>
      <p role="status" className="text-ui text-ink-muted">
        {detect.data
          ? detect.data.found
            ? "A v1 install was found on this machine."
            : "No v1 install was found in the usual places. The import page says where it looked."
          : "Looking for v1"}
      </p>
    </Group>
  );
}
function HintsGroup() {
  const mobile = useMedia(BELOW_MD);
  const [forgot, setForgot] = useState(false);
  return (
    <Group
      title="Tours and hints"
      note="Hints live in this browser. Tour completion follows your account across devices."
    >
      <div className="flex flex-wrap gap-2">
        {!mobile ? (
          <Button variant="tonal" onClick={requestWalkthrough}>
            Replay the tour
          </Button>
        ) : null}
        <Button
          onClick={() => {
            for (const key of FORGET_KEYS) {
              try {
                window.localStorage.removeItem(key);
              } catch {
                // Nothing to forget without storage.
              }
            }
            setForgot(true);
          }}
        >
          Forget dismissed hints, setup marks and the checklist
        </Button>
      </div>
      {forgot ? (
        <p role="status" className="text-ui text-ink-muted">
          Forgotten in this browser. The checklist will show again.
        </p>
      ) : null}
    </Group>
  );
}
function BuildGroup() {
  const build = useServerBuild();
  const account = useTool("account.get", {});
  const address = useTool("reaching.address", {});
  const [desktop, setDesktop] = useState<string | null>(null);
  useEffect(() => {
    void shellInfo()
      .then((i) => setDesktop(i ? `${i.version} (${i.platform})` : null))
      .catch(() => undefined);
  }, []);
  const notRecorded = "Not recorded in this build";
  const addon = account.data?.addon;
  const rows: [string, string][] = [
    ["Version", build.data?.version ?? "..."],
    ["Commit", notRecorded],
    ["Build date", notRecorded],
    ["Edition", build.data?.edition === "enterprise" ? "Enterprise" : "Server Edition"],
    ["Official build", build.data ? (build.data.official ? "Yes" : "No, built from source") : "..."],
    [
      "Add-on",
      addon ? (addon.available ? "Available" : `Not available: ${addon.reason ?? "no add-on"}`) : "...",
    ],
    ["Add-on version", "Not reported"],
    ["Public address", address.data ? `${address.data.url} (${address.data.source})` : "..."],
    ...(desktop ? ([["Desktop app", desktop]] as [string, string][]) : []),
  ];
  const copy = (text: string) =>
    void writeClipboard(text).then(
      () => toast("Copied"),
      () =>
        toast({
          title: "Couldn't copy",
          tone: "error",
        }),
    );
  return (
    <Group title="Build" note="For a bug report. Nothing here is secret.">
      <SettingsList label="Build details">
        {rows.map(([label, value]) => (
          <SettingRow key={label} label={label}>
            <span className="min-w-0 font-mono text-ui text-ink [overflow-wrap:anywhere]">{value}</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Copy ${label}`}
              onClick={() => copy(`${label}: ${value}`)}
            >
              Copy
            </Button>
          </SettingRow>
        ))}
      </SettingsList>
      <Button
        className="self-start"
        onClick={() => copy(rows.map(([label, value]) => `${label}: ${value}`).join("\n"))}
      >
        Copy all
      </Button>
    </Group>
  );
}
function DiagnosticsGroup() {
  const api = useApi();
  const [name, setName] = useState("");
  const [answer, setAnswer] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    const tool = name.trim();
    const def = (
      uiTools as Record<
        string,
        | {
            access: string;
            scope: string;
          }
        | undefined
      >
    )[tool];
    if (!def)
      return setAnswer({
        ok: false,
        text: `${tool || "That"} isn't a tool this app calls.`,
      });
    if (def.access !== "read")
      return setAnswer({
        ok: false,
        text: `${tool} isn't a read tool. Only read tools can be shown here.`,
      });
    if (def.scope === "space")
      return setAnswer({
        ok: false,
        text: `${tool} runs inside a space. Open a space to check it.`,
      });
    setBusy(true);
    try {
      const out = await api.callTool(tool as ToolName, {} as never);
      setAnswer({
        ok: true,
        text: JSON.stringify(out, null, 2),
      });
    } catch (e) {
      setAnswer({
        ok: false,
        text: e instanceof Error ? e.message : "The call failed.",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group title="Diagnostics">
      <Link
        to={settingsPath("health")}
        className="self-start text-ui font-medium text-splash-ink underline underline-offset-2"
      >
        Open Health and logs
      </Link>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <label htmlFor="dev-tool" className="text-ui font-medium text-ink-muted">
          Show a read tool's raw answer
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="dev-tool"
            className={`${field} min-w-0 flex-1 font-mono`}
            placeholder="machine.get"
            value={name}
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
          />
          <Button type="submit" variant="neutral" disabled={busy || !name.trim()}>
            {busy ? "Asking" : "Show the answer"}
          </Button>
        </div>
        <p className="text-micro text-ink-subtle">
          Called as you, with no input, through the same checks as everything else.
        </p>
      </form>
      {answer ? (
        <pre
          role={answer.ok ? "status" : "alert"}
          className={`max-h-80 overflow-auto rounded-md p-3 font-mono text-micro ${answer.ok ? "bg-well text-ink" : "bg-well text-error-ink"}`}
        >
          {answer.text}
        </pre>
      ) : null}
    </Group>
  );
}

/** Settings > Developer. */
export function DeveloperSection() {
  const navigate = useNavigate();
  return (
    <div className="flex flex-col gap-6">
      <Group
        title="Developer mode"
        note="Hidden tools for people working on TurnPanel itself. It is on in this browser only."
      >
        <SettingsList label="Developer mode">
          <SettingRow label="Developer mode" hint="Turning it off hides this section again.">
            <Switch
              label="Developer mode"
              checked
              onCheckedChange={(on) => {
                if (on) return;
                setDeveloperMode(false);
                navigate(settingsPath("profile"), {
                  replace: true,
                });
              }}
            />
          </SettingRow>
        </SettingsList>
      </Group>
      <OnboardingGroup />
      <ImportGroup />
      <HintsGroup />
      <BuildGroup />
      <DiagnosticsGroup />
    </div>
  );
}
