import { ClockIcon } from "@heroicons/react/24/outline";
import { type FormEvent, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTool } from "../../api/hooks";
import { isAdminRole } from "../../auth/session";
import { RestoreFromBackupLink } from "../../backups/SetupRestore";
import { Button, field } from "../../design/button";
import { Labeled, Loaded } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { MoveFromAnotherLink } from "../../move/SetupMove";
import { connectToWorkspace, inDesktopShell } from "../../shell/desktop";
import { LogoGroup, NameGroup } from "../../workspace/Organization";
import { TitleBarColourGroup } from "../../workspace/TitleBarColour";
import { AgentsArt, SandboxArt, SignInArt, TeamArt, ToolsArt, ValueCard } from "../art";
import { useSetup } from "../context";
import { setupPath } from "../steps";

/**
 * The first page (screens.md sections 3.1 and 3.2): what this variant is for as illustrated cards, how long
 * setup takes, and a single way forward.
 */
export function WelcomePage() {
  const navigate = useNavigate();
  const { search } = useLocation();
  const { ownerExists, steps, replay, variant, firstSpace, me, advance, mark } = useSetup();
  const resume = steps.find((s) => s.id !== "welcome" && s.status === "todo");
  const personal = variant === "personal";
  // Signed in already (an owner made elsewhere, such as on a TurnPanel Cloud computer, or coming back): Welcome names
  // the organization and dresses it, and moving on records the page as done.
  if (!personal && ownerExists && !replay && me && isAdminRole(me.role))
    return <WelcomeBack onNext={() => advance("welcome", "done")} />;
  return (
    <>
      <StepHeading
        hero
        title={personal ? "Welcome to TurnPanel" : "Welcome to Server Edition"}
        intro={
          personal
            ? "Everything you need to work with AI agents, on your own computer."
            : "A shared organization where your team's agents work safely side by side."
        }
      />
      <Rise>
        {/* Four cards for Server sit two by two on a wide screen, so Get started stays above the fold. */}
        <ul
          className={personal ? "flex flex-col gap-3" : "grid gap-3 lg:grid-cols-2"}
          aria-label="What you get"
        >
          {personal ? (
            <>
              <ValueCard art={<AgentsArt />} title="All your agents together">
                Claude Code, Codex, Cursor and the rest in one place, each signed in with your own account.
              </ValueCard>
              <ValueCard art={<SandboxArt />} title="Sandboxed for safety">
                On Apple-silicon Macs, regular spaces run in virtual machines. On Windows, spaces run directly
                on this computer; the app explains that before you use them.
              </ValueCard>
              <ValueCard art={<ToolsArt />} title="Build your own tools">
                Ask an agent for a small app and it appears in your space, made with the App SDK.
              </ValueCard>
            </>
          ) : (
            <>
              <ValueCard art={<TeamArt />} title="Built for teams" stacked>
                Spaces, jobs and files that everyone on the team shares, with roles for who can do what.
              </ValueCard>
              <ValueCard art={<SignInArt />} title="Secure sign-in" stacked>
                Passwords and passkeys out of the box. Invite others when you need to collaborate.
              </ValueCard>
              <ValueCard art={<SandboxArt tone="primary" />} title="Isolated in sandboxes" stacked>
                Each space runs in its own virtual machine, so one team's work never touches another's.
              </ValueCard>
              <ValueCard art={<AgentsArt />} title="Everyone's agents" stacked>
                The agents your team already uses, each person signed in with their own account.
              </ValueCard>
            </>
          )}
        </ul>
      </Rise>
      {personal && !ownerExists && !replay && inDesktopShell() ? <JoinTeam /> : null}
      {/* Personal has no owner page, so restoring from a backup is offered here, before anything is made. */}
      {personal && !replay && !firstSpace ? <RestoreFromBackupLink /> : null}
      {!replay ? <MoveFromAnotherLink /> : null}
      <StepFooter
        secondary={
          <span className="inline-flex items-center gap-1.5 px-2 text-ui text-ink-subtle">
            <ClockIcon aria-hidden="true" className="size-4" />
            {personal ? "Takes about 2 minutes" : "About 10 minutes"}
          </span>
        }
        primary={
          <Button
            variant="primary"
            onClick={() => {
              // Welcome records itself done like every page (screens.md section 3), so the step list shows it
              // passed rather than unfilled once setup moves on.
              mark("welcome", "done");
              navigate(
                setupPath(
                  // Personal has no account page, so there is always a next page to open.
                  personal
                    ? (resume?.id ?? steps[1]?.id ?? "agents")
                    : ownerExists
                      ? (resume?.id ?? "owner")
                      : (steps[1]?.id ?? "owner"),
                  search,
                ),
              );
            }}
          >
            {ownerExists && resume && !replay ? "Continue setup" : "Get started"}
          </Button>
        }
      />
    </>
  );
}

/**
 * Welcome for a signed-in admin (screens.md section 3): the organization's name, and under "More options" its logo
 * and title bar colour, each saved on its own; Get started opens the next page.
 */
function WelcomeBack({ onNext }: { onNext: () => void }) {
  const settings = useTool("settings.get", {});
  return (
    <>
      <StepHeading
        hero
        title="Welcome to your TurnPanel"
        intro="A few short steps: a space to work in, your agents, and your team. Skip anything and come back to it later."
      />
      <Rise>
        <Loaded query={settings} label="Loading your organization" rows={2}>
          {(s) => (
            <div className="flex flex-col gap-6 rounded-lg border border-line bg-sheet p-4 sm:p-5">
              <NameGroup settings={s} />
              <details className="group flex flex-col gap-4">
                <summary className="w-fit cursor-pointer rounded-xs text-ui font-medium text-splash-ink underline underline-offset-2">
                  More options: logo and title bar colour
                </summary>
                <div className="mt-4 flex flex-col gap-6">
                  <LogoGroup settings={s} />
                  <TitleBarColourGroup settings={s} />
                </div>
              </details>
            </div>
          )}
        </Loaded>
      </Rise>
      <StepFooter
        secondary={
          <span className="inline-flex items-center gap-1.5 px-2 text-ui text-ink-subtle">
            <ClockIcon aria-hidden="true" className="size-4" />
            About 5 minutes
          </span>
        }
        primary={
          <Button variant="primary" onClick={onNext}>
            Get started
          </Button>
        }
      />
    </>
  );
}

/** The desktop app only, before anything is made: show a team's server in this window instead of this computer's. */
function JoinTeam() {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const connect = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await connectToWorkspace(url.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  if (!open)
    return (
      <Rise>
        <button
          type="button"
          className="rounded-xs px-1 text-ui text-ink-subtle underline underline-offset-2"
          onClick={() => setOpen(true)}
        >
          Joining a team? Connect to your team's TurnPanel instead.
        </button>
      </Rise>
    );
  return (
    <Rise className="flex flex-col gap-2">
      <form onSubmit={(e) => void connect(e)} className="flex flex-col gap-2">
        <Labeled label="Your team's TurnPanel address" hint="Your team's admin can give you this.">
          <input
            type="url"
            className={field}
            placeholder="https://turnpanel.example.org"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
          />
        </Labeled>
        <Button type="submit" className="self-start" disabled={!url.trim()}>
          Connect to my team
        </Button>
      </form>
      {error ? (
        <OutcomeBlock tone="warning" title="Not connected">
          {error}
        </OutcomeBlock>
      ) : null}
    </Rise>
  );
}
