import { CheckCircleIcon, MinusCircleIcon } from "@heroicons/react/20/solid";
import { useState } from "react";
import { useTool, useToolMutation } from "../../api/hooks";
import { hasComposerDraft, newJobDraftKey } from "../../composer/drafts";
import { Button } from "../../design/button";
import { pluralise } from "../../design/format";
import { Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { needsSignIn } from "../../harnesses/harness";
import { usableModel } from "../../models/availability";
import { ChecklistItems, useChecklist } from "../../onboarding/checklist";
import { DoneArt } from "../art";
import { useSetup } from "../context";
import { readStart, suggestedPrompt } from "../starting-point";
import { TelemetryChoice } from "../TelemetryChoice";
import { WALKTHROUGH_VERSION } from "../tour";

/** The desktop layout, where the tour runs (screens.md section 6, ticket #172); a phone never offers it. */
const desktopLayout = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(min-width: 768px)").matches
    : true;

/**
 * The last page (screens.md section 3): what setup did, in a few lines, the getting-started checklist that lives on
 * in the app, and the first action, "Start your first job", which opens the new space's composer with a suggested
 * prompt. On the desktop layout it offers the short tour of the app.
 */
export function DonePage() {
  const { variant, firstSpace: project, computer, me, steps, advance, back } = useSetup();
  const firstSpace = project ?? computer;
  const personal = variant === "personal";
  const { items } = useChecklist(firstSpace, variant);
  const harnesses = useTool("harnesses.list", {}, { space: firstSpace?.id, enabled: Boolean(firstSpace) });
  const invites = useTool("people.invites", {}, { enabled: !personal });
  const people = useTool("people.list", {}, { enabled: !personal });
  const models = useTool("models.list", { spaceId: firstSpace?.id });
  const setPreferences = useToolMutation("preferences.set");
  const desktop = desktopLayout();
  const [tour, setTour] = useState(true);

  const personId = me?.id ?? "";
  const connected = (harnesses.data?.items ?? []).filter((h) =>
    h.id === "pi"
      ? h.installed && !!models.data?.items.some(usableModel)
      : h.installed && !needsSignIn(h, personId),
  );
  const waiting = (invites.data?.items ?? []).filter((i) => !i.expired).length;
  const others = Math.max(0, (people.data?.items.length ?? 1) - 1);
  const skipped = (id: string) => steps.find((s) => s.id === id)?.status === "skipped";

  // isLoading, not isPending: a query that is off (no space yet, or a personal setup) is pending forever.
  const agentsLoading = harnesses.isLoading || models.isLoading;
  const teamLoading = invites.isLoading || people.isLoading;

  const lines: { label: string; done: boolean; detail: string; loading?: boolean }[] = [
    {
      label: "Space",
      done: Boolean(firstSpace),
      detail: firstSpace
        ? `${firstSpace.icon ? `${firstSpace.icon} ` : ""}${firstSpace.name}`
        : "Not made yet. Make one with the + in the rail.",
    },
    {
      label: "Agents",
      loading: agentsLoading,
      done: connected.length > 0,
      detail:
        connected.length > 0
          ? connected.map((h) => h.label).join(", ")
          : "Connect a model in Settings, Models or sign in to an agent in Tools.",
    },
    ...(personal
      ? []
      : [
          {
            label: "Team",
            loading: teamLoading,
            done: waiting + others > 0,
            detail:
              waiting + others > 0
                ? [
                    others > 0 ? `${pluralise(others, "person", "people")} in` : "",
                    waiting > 0 ? `${pluralise(waiting, "invitation")} waiting` : "",
                  ]
                    .filter(Boolean)
                    .join(", ")
                : skipped("invite")
                  ? "Skipped. Invite people any time from Settings, People."
                  : "Nobody invited yet.",
          },
        ]),
  ];

  const finish = () => {
    // Leaving the tour out is remembered for this person on every device, as Skip in the tour itself is.
    if (desktop && !tour) setPreferences.mutate({ walkthroughVersion: WALKTHROUGH_VERSION });
    const prompt = suggestedPrompt(readStart());
    advance(
      "done",
      "done",
      firstSpace && hasComposerDraft(newJobDraftKey(firstSpace.id))
        ? `/spaces/${firstSpace.id}/jobs/new`
        : firstSpace
          ? `/spaces/${firstSpace.id}/jobs/new?prompt=${encodeURIComponent(prompt)}`
          : "/",
    );
  };

  return (
    <>
      <StepHeading
        title={
          agentsLoading
            ? "Checking your setup"
            : !firstSpace
              ? "Add a space to start"
              : !connected.length
                ? "Connect an agent to start"
                : personal
                  ? "You're all set"
                  : "Your organization is ready"
        }
        intro={
          connected.length
            ? "Your agents are configured. The first job will check the connection."
            : "You can explore TurnPanel and connect an agent later."
        }
      />
      <Rise>
        <DoneArt />
      </Rise>
      <Rise>
        <ul
          aria-label="What setup did"
          className="flex flex-col gap-2 rounded-lg border border-line bg-sheet p-4"
        >
          {lines.map((l) => (
            <li key={l.label} aria-busy={l.loading || undefined} className="flex min-w-0 items-start gap-3">
              {l.loading ? (
                <span aria-hidden="true" className="skeleton mt-0.5 size-5 shrink-0 rounded-full" />
              ) : l.done ? (
                <CheckCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-accent-deep" />
              ) : (
                <MinusCircleIcon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-ink-subtle" />
              )}
              <span className="flex min-w-0 flex-col">
                <span className="text-ui font-semibold text-ink">{l.label}</span>
                {l.loading ? (
                  <span role="status" className="flex h-5 items-center">
                    <span className="sr-only">Checking</span>
                    <span aria-hidden="true" className="skeleton h-3 w-48" />
                  </span>
                ) : (
                  <span className="text-ui text-ink-muted [overflow-wrap:anywhere]">{l.detail}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </Rise>
      <Rise>
        <section aria-label="Getting started" className="rounded-lg border border-line bg-sheet p-4">
          <ChecklistItems items={items} />
          <div className="mt-3 grid gap-2 border-t border-line pt-3 text-ui text-ink-muted">
            <p>
              <strong className="text-ink">Director</strong> can coordinate jobs across spaces. Review
              requests to run automations as you in the conversation. On your phone, tap Canvas in the chat
              header to see shared results.
            </p>
            {firstSpace ? (
              <p>
                <strong className="text-ink">Apps</strong> brings your tools and shortcuts together. Use Edit
                apps to rearrange or hide them.
                {firstSpace.kind === "regular"
                  ? " In a container, open Desktop to set up a graphical workspace. Chromium is optional."
                  : ""}
              </p>
            ) : null}
          </div>
        </section>
      </Rise>
      <Rise>
        <TelemetryChoice />
      </Rise>
      {desktop ? (
        <Rise>
          <label className="flex items-center gap-2 text-ui text-ink">
            <input type="checkbox" checked={tour} onChange={(e) => setTour(e.target.checked)} />
            Show me around the app (a short tour)
          </label>
        </Rise>
      ) : null}
      <StepFooter
        onBack={() => back("done")}
        secondary={
          firstSpace && !agentsLoading && !connected.length ? (
            <Button
              onClick={() => back(personal || !steps.some((s) => s.id === "invite") ? "done" : "invite")}
            >
              Connect an agent
            </Button>
          ) : null
        }
        primary={
          <Button variant="primary" onClick={finish}>
            {firstSpace && connected.length ? "Start your first job" : "Open TurnPanel"}
          </Button>
        }
      />
    </>
  );
}
