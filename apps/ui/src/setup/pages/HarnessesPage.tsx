import { CheckCircleIcon } from "@heroicons/react/20/solid";
import { useQueryClient } from "@tanstack/react-query";
import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { useEffect, useRef, useState } from "react";
import { useApi, useTool, useToolMutation } from "../../api/hooks";
import { Button } from "../../design/button";
import { Labeled, Select } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { HarnessSignInButton } from "../../harnesses/HarnessLogin";
import { HarnessLogo } from "../../harnesses/HarnessLogo";
import { type HarnessInfo, myAccount, needsSignIn } from "../../harnesses/harness";
import { usableModel } from "../../models/availability";
import { BackgroundAgentPicker } from "../../models-page/BackgroundAgentPicker";
import { PiQuickStart } from "../../models-page/PiQuickStart";
import { GithubDeviceSignIn } from "../../people/GithubDeviceSignIn";
import { AGENT_LINES } from "../AgentGrid";
import { useSetup } from "../context";
import { ProviderForm } from "./ModelsPage";

/**
 * "Connect your agents" (screens.md section 3): every harness TurnPanel runs, with its mark and one line, and for each
 * the harness's own sign-in (a subscription or an API key, harnesses.md section 6), more than one account where the
 * harness allows it, and its state ("Connected · ada@example.org"). Pi connects through a model provider, including
 * any OpenAI-compatible endpoint. Then the space's default harness and model, and GitHub if wanted. Continuing needs
 * one connected harness; skipping says jobs need one.
 */
export function HarnessesPage() {
  const { firstSpace: project, computer, me, advance, back, skipCost } = useSetup();
  const firstSpace = project ?? computer;
  const api = useApi();
  const client = useQueryClient();
  const personId = me?.id ?? "";
  const spaceId = firstSpace?.id;
  const harnesses = useTool("harnesses.list", {}, { space: spaceId, enabled: Boolean(spaceId) });
  const models = useTool("models.list", { spaceId: firstSpace?.id });
  const [adding, setAdding] = useState<Record<string, "adding" | string>>({});
  const items = harnesses.data?.items ?? [];
  const byId = new Map(items.map((h) => [h.id, h]));
  const piModels = (models.data?.items ?? []).filter(usableModel);
  const connected = (h: HarnessInfo): boolean =>
    h.id === "pi" ? h.installed && piModels.length > 0 : h.installed && !needsSignIn(h, personId);
  const ready = items.filter(connected);

  const add = async (id: string) => {
    if (!spaceId) return;
    setAdding((a) => ({ ...a, [id]: "adding" }));
    try {
      await api.callTool("harnesses.install", { harness: id }, { space: spaceId });
      setAdding(({ [id]: _, ...rest }) => rest);
    } catch (e) {
      setAdding((a) => ({ ...a, [id]: e instanceof Error ? e.message : "It didn't install. Try again." }));
    }
    void client.invalidateQueries({ queryKey: ["tool", "harnesses.list"] });
  };

  if (!firstSpace)
    return (
      <>
        <StepHeading
          title="Connect your agents"
          intro="Agents run in a space, so they are connected in one. Make your first space, then come back here."
        />
        <StepFooter
          onBack={() => back("harnesses")}
          onSkip={() => advance("harnesses", "skipped")}
          skipNote={skipCost("harnesses")}
          primary={
            <Button variant="primary" onClick={() => back("harnesses")}>
              Make a space first
            </Button>
          }
        />
      </>
    );

  return (
    <>
      <StepHeading
        title="Connect your agents"
        intro={
          "For " +
          firstSpace.name +
          ", connect a model for Pi or sign in with an existing subscription. You can also skip this step."
        }
      />
      <Rise>
        <details id="custom-model" className="group rounded-md border border-line bg-sheet p-3">
          <summary className="cursor-pointer rounded-xs text-ui font-medium text-ink">
            Use your own model (any OpenAI-compatible endpoint)
          </summary>
          <div className="mt-3">
            <ProviderForm defaultKind="openai_compatible" />
          </div>
        </details>
      </Rise>
      <Rise>
        <div className="mb-3">
          <PiQuickStart spaces={[firstSpace]} />
        </div>
        <ul aria-label="Agents" className="flex flex-col gap-2.5">
          {HARNESS_CATALOGUE.map((entry) => {
            const h = byId.get(entry.id);
            const on = h ? connected(h) : false;
            const account = h && on ? myAccount(h, personId) : null;
            const state = adding[entry.id];
            return (
              <li
                key={entry.id}
                className={`flex min-w-0 flex-wrap items-center gap-3 rounded-md border p-3 transition-colors duration-[240ms] ${
                  on
                    ? "border-accent/50 bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))]"
                    : "border-line bg-sheet"
                }`}
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-sm bg-well text-ink">
                  <HarnessLogo id={entry.id} label={entry.label} className="size-5" />
                </span>
                <span className="flex min-w-0 flex-1 basis-48 flex-col">
                  <span className="text-body font-semibold text-ink">{entry.label}</span>
                  <span className={`text-ui ${on ? "text-accent-deep" : "text-ink-muted"}`}>
                    {on
                      ? entry.id === "pi"
                        ? `Configured · ${piModels.length === 1 ? "1 model" : `${piModels.length} models`}`
                        : `Connected${account ? ` · ${account}` : ""}`
                      : state && state !== "adding"
                        ? state
                        : (AGENT_LINES[entry.id] ?? "")}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap items-center gap-2">
                  {entry.id === "pi" ? (
                    on ? (
                      <CheckCircleIcon aria-label="Connected" className="size-5 text-accent-deep" />
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const details = document.getElementById("custom-model");
                          if (details instanceof HTMLDetailsElement) {
                            details.open = true;
                            details.querySelector("input")?.focus();
                            details.scrollIntoView?.({ block: "start" });
                          }
                        }}
                        className="text-ui font-medium link"
                      >
                        Add a model
                      </button>
                    )
                  ) : !h?.installed ? (
                    <Button
                      size="sm"
                      variant="tonal"
                      disabled={state === "adding" || harnesses.isPending}
                      aria-label={`Add ${entry.label}`}
                      onClick={() => void add(entry.id)}
                    >
                      {state === "adding" ? "Adding" : "Add"}
                    </Button>
                  ) : on ? (
                    <HarnessSignInButton
                      size="sm"
                      variant="ghost"
                      label="Add an account"
                      addAccount
                      spaceId={firstSpace.id}
                      spaceName={firstSpace.name}
                      harness={h}
                      aria-label={`Add another ${entry.label} account`}
                    />
                  ) : (
                    <HarnessSignInButton
                      size="sm"
                      variant="primary"
                      label="Sign in"
                      spaceId={firstSpace.id}
                      spaceName={firstSpace.name}
                      harness={h}
                      aria-label={`Sign in to ${entry.label}`}
                    />
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </Rise>
      {ready.length > 0 ? (
        <Rise>
          <DefaultHarness spaceId={firstSpace.id} ready={ready} />
        </Rise>
      ) : null}
      <Rise>
        <section
          aria-label="Background agent"
          className="flex flex-col gap-2 rounded-md border border-line bg-sheet p-3"
        >
          <h2 className="text-body font-semibold">Background agent</h2>
          <p className="text-ui text-ink-muted">
            Choose which agent learns shared memories and skills. This uses the selected account's usage
            limits.
          </p>
          <BackgroundAgentPicker spaceId={firstSpace.id} mayEdit legacy={false} />
        </section>
      </Rise>
      <Rise>
        <GithubSection spaceId={firstSpace.id} />
      </Rise>
      <StepFooter
        onBack={() => back("harnesses")}
        onSkip={() => advance("harnesses", "skipped")}
        skipLabel="Skip, I'll connect later"
        skipNote={skipCost("harnesses")}
        primary={
          <Button
            variant="primary"
            disabled={ready.length === 0}
            onClick={() => advance("harnesses", "done")}
          >
            Continue
          </Button>
        }
      />
    </>
  );
}

/** The space's default harness and model (`space.settings.set` `defaultHarnessModel`), from those connected. */
function DefaultHarness({ spaceId, ready }: { spaceId: string; ready: HarnessInfo[] }) {
  const client = useQueryClient();
  const settings = useTool("space.settings.get", {}, { space: spaceId });
  const save = useToolMutation("space.settings.set", {
    space: spaceId,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] }),
  });
  const saved = settings.data?.defaultHarnessModel ?? null;
  // The first connected harness that isn't pi, when nothing was chosen yet.
  const preferred = ready.find((h) => h.id !== "pi") ?? ready[0];
  const harness =
    saved && ready.some((h) => h.id === saved.harness) ? saved.harness : (preferred?.id ?? "pi");
  const anyModel = harness === "pi";
  const own = useTool("harnesses.models", { harness }, { space: spaceId, enabled: !anyModel });
  const piModels = useTool("models.list", { spaceId }, { enabled: anyModel });
  const options = anyModel
    ? (piModels.data?.items.filter(usableModel) ?? []).map((m) => ({ value: m.id, label: m.name }))
    : (own.data?.items ?? []).map((m) => ({ value: m.id, label: m.label }));
  const model = saved?.harness === harness ? saved.model : null;
  const { mutate } = save;
  // A first default is a one-time suggestion. Never write over a configured space during replay or refetch.
  const suggested = useRef<string | null>(null);
  useEffect(() => {
    if (!settings.data || saved || !preferred || suggested.current === spaceId) return;
    suggested.current = spaceId;
    mutate({ defaultHarnessModel: { harness: preferred.id, model: null } });
  }, [settings.data, saved, preferred, spaceId, mutate]);
  return (
    <section
      aria-label="Default for new jobs"
      className="flex flex-col gap-3 rounded-md border border-line p-3"
    >
      <p className="text-body font-semibold text-ink">Default for new jobs</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Agent">
          <Select
            label="Agent"
            value={harness}
            onValueChange={(id) => save.mutate({ defaultHarnessModel: { harness: id, model: null } })}
            options={ready.map((h) => ({ value: h.id, label: h.label }))}
          />
        </Labeled>
        <Labeled label="Model">
          <Select
            label="Model"
            value={model ?? ""}
            onValueChange={(m) => save.mutate({ defaultHarnessModel: { harness, model: m || null } })}
            options={[
              { value: "", label: anyModel ? "Choose in New job" : "The agent's own default" },
              ...options,
            ]}
          />
        </Labeled>
      </div>
      {save.error ? <p className="text-ui text-error-ink">{save.error.message}</p> : null}
    </section>
  );
}

/** GitHub for this person in the space, by device sign-in (secrets.md section 6), so jobs can clone and push. */
function GithubSection({ spaceId }: { spaceId: string }) {
  const client = useQueryClient();
  const status = useTool("github.account", {});
  const [open, setOpen] = useState(false);
  if (status.data?.unavailable) return null;
  if (status.data?.signedIn)
    return (
      <OutcomeBlock tone="success" title="GitHub connected">
        {status.data.login ? `Signed in as ${status.data.login}.` : "Jobs can clone and push."}
      </OutcomeBlock>
    );
  return (
    <section aria-label="GitHub" className="flex flex-col gap-2 rounded-md border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 flex-col">
          <span className="text-body font-semibold text-ink">GitHub (optional)</span>
          <span className="text-ui text-ink-muted">
            So jobs can clone your repositories and open pull requests.
          </span>
        </span>
        {open ? null : (
          <Button size="sm" variant="tonal" onClick={() => setOpen(true)}>
            Connect GitHub
          </Button>
        )}
      </div>
      {open ? (
        <GithubDeviceSignIn
          spaceId={spaceId}
          newAccount
          onSignedIn={() => {
            setOpen(false);
            void client.invalidateQueries({ queryKey: ["tool", "github.account"] });
          }}
        />
      ) : null}
    </section>
  );
}
