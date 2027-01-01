import { CheckCircleIcon } from "@heroicons/react/20/solid";
import { useTool } from "../../api/hooks";
import { Button } from "../../design/button";
import { Loaded } from "../../design/kit";
import { Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { HarnessSignInButton } from "../../harnesses/HarnessLogin";
import { HarnessLogo } from "../../harnesses/HarnessLogo";
import { accountWhere, myLogin, needsSignIn } from "../../harnesses/harness";
import { usableModel } from "../../models/availability";
import { useSetup } from "../context";

/**
 * "Sign in to your agents" (screens.md section 3.1, step 5): a row per installed agent with its state and the
 * harness's own sign-in dialog (harnesses.md section 6). Signed-in rows turn green. Skipping leaves the rest for
 * the getting-started checklist. pi needs a model rather than a sign-in, so its row says what fits this computer.
 */
export function SignInPage() {
  const { firstSpace: project, computer, me, advance, back, skipCost } = useSetup();
  const firstSpace = project ?? computer;
  const harnesses = useTool("harnesses.list", {}, { space: firstSpace?.id, enabled: Boolean(firstSpace) });
  const models = useTool("models.list", { spaceId: firstSpace?.id }, { enabled: !!firstSpace });
  const rows = (harnesses.data?.items ?? []).filter((h) => h.installed && h.id !== "pi");
  const personId = me?.id ?? "";
  const waiting = rows.filter((h) => needsSignIn(h, personId));
  const allIn = rows.length === 0 || waiting.length === 0;
  return (
    <>
      <StepHeading
        title="Sign in to your agents"
        intro="Each agent uses your own account with its maker. You sign in on their page; TurnPanel never sees your password."
      />
      <Rise className="flex flex-col gap-2.5">
        {firstSpace ? (
          <Loaded
            query={harnesses}
            label="Looking at your agents"
            empty="No agent besides pi is installed yet. Add one from the space's Tools page any time."
            isEmpty={() => rows.length === 0}
            rows={2}
          >
            {() => (
              <ul aria-label="Your agents" className="flex flex-col gap-2.5">
                {rows.map((h) => {
                  const login = myLogin(h, personId);
                  const signedIn = !needsSignIn(h, personId);
                  return (
                    <li
                      key={h.id}
                      className={`flex min-w-0 flex-wrap items-center gap-3 rounded-md border p-3 transition-colors duration-[240ms] ${
                        signedIn
                          ? "border-accent/50 bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-sheet))]"
                          : "border-line bg-sheet"
                      }`}
                    >
                      <span className="grid size-10 shrink-0 place-items-center rounded-sm bg-well text-ink">
                        <HarnessLogo id={h.id} label={h.label} className="size-5" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-body font-semibold text-ink">{h.label}</span>
                        <span className={`text-ui ${signedIn ? "text-accent-deep" : "text-ink-muted"}`}>
                          {signedIn
                            ? `${login?.accountLabel ? `Signed in as ${login.accountLabel}` : "Signed in"}, ${accountWhere(h)}`
                            : login?.state === "pending"
                              ? "Signing in"
                              : "Not signed in"}
                        </span>
                      </span>
                      {signedIn ? (
                        <span className="inline-flex items-center gap-1 text-ui font-medium text-accent-deep">
                          <CheckCircleIcon aria-hidden="true" className="size-5" />
                          Signed in
                        </span>
                      ) : firstSpace ? (
                        <HarnessSignInButton
                          variant="primary"
                          size="sm"
                          label="Sign in"
                          spaceId={firstSpace.id}
                          spaceName={firstSpace.name}
                          harness={h}
                          aria-label={`Sign in to ${h.label}`}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Loaded>
        ) : null}
        <div className="flex min-w-0 items-center gap-3 rounded-md bg-well p-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-sm bg-sheet text-ink">
            <HarnessLogo id="pi" label="pi" className="size-5" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-body font-semibold text-ink">pi</span>
            <span className="text-ui text-ink-muted">
              {models.data?.items.some(usableModel)
                ? "Model configured. Review it in the next step."
                : "Needs a model. Add a provider or your own inference endpoint in the next step."}
            </span>
          </span>
        </div>
      </Rise>
      <StepFooter
        onBack={() => back("sign-in")}
        onSkip={() => advance("sign-in", "skipped")}
        skipLabel="Skip, I'll sign in later"
        skipNote={skipCost("sign-in")}
        primary={
          <Button variant="primary" disabled={!allIn} onClick={() => advance("sign-in", "done")}>
            Continue
          </Button>
        }
      />
    </>
  );
}
