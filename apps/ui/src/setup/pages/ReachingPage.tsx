import { accountTools } from "@turnpanel/api";
import { useState } from "react";
import { useTool } from "../../api/hooks";
import { Button } from "../../design/button";
import { Loaded } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { HttpsForm, TunnelBlock } from "../../workspace/RemoteAccess";
import { useSetup } from "../context";

const REACH = [
  {
    id: "local",
    label: "Local network only",
    words: "Plain HTTP on this network. Free. Not encrypted, no passkeys, shorter sessions.",
  },
  {
    id: "domain",
    label: "Your own domain",
    words:
      "A certificate TurnPanel obtains and renews for a name you own. Free apart from the domain. Reaches the organization from outside.",
  },
  {
    id: "tunnel",
    label: "The TurnPanel tunnel",
    words:
      "Reach this organization without opening a port. Remote access costs $8/month and includes three machines.",
  },
  {
    id: "own",
    label: "Your own certificate or reverse proxy",
    words: "Bring a certificate, Tailscale or a proxy such as nginx or Caddy. Free.",
  },
] as const;
type Choice = (typeof REACH)[number]["id"];

const REACH_MODE = { domain: "acme", own: "files" } as const;

/** How people reach the workspace. Local only is the default and exposes nothing; the tunnel sits beside the free options with its plan stated. */
export function ReachingPage() {
  const { advance, back, isLast, skipCost } = useSetup();
  const [choice, setChoice] = useState<Choice>("local");
  const settings = useTool("settings.get", {});
  const tunnel = useTool("tunnel.status", {});
  const mode = settings.data?.https.mode ?? "off";
  const reachedBy =
    tunnel.data?.enabled && tunnel.data.state === "connected"
      ? `the tunnel at ${tunnel.data.address}`
      : mode === "acme"
        ? `your own domain ${settings.data?.https.domain ?? ""}`.trim()
        : mode === "files"
          ? "your own certificate"
          : mode === "tailscale"
            ? "a Tailscale certificate"
            : null;
  const canContinue = choice === "local" || reachedBy !== null;
  return (
    <>
      <StepHeading title="Reaching it" intro="How people get to this organization." />
      {reachedBy ? (
        <Rise>
          <OutcomeBlock tone="success" title="People can reach the organization">
            Through {reachedBy}.
          </OutcomeBlock>
        </Rise>
      ) : null}
      <Rise>
        <fieldset className="flex flex-col gap-1">
          <legend className="sr-only">How people reach the organization</legend>
          {REACH.filter(
            (r) => r.id !== "tunnel" || (tunnel.data && tunnel.data.reason !== accountTools.ADDON_MISSING),
          ).map((r) => (
            <label
              key={r.id}
              className={`flex cursor-pointer items-start gap-3 rounded-md px-4 py-3 hover:bg-wash ${
                choice === r.id ? "bg-well" : ""
              }`}
            >
              <input
                type="radio"
                name="reach"
                className="mt-1 size-4 shrink-0 accent-[var(--color-splash)]"
                checked={choice === r.id}
                onChange={() => setChoice(r.id)}
              />
              <span className="flex flex-col gap-1">
                <span className="text-body font-medium">{r.label}</span>
                <span className="text-ui text-ink-muted">{r.words}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </Rise>
      {choice === "domain" || choice === "own" ? (
        <Loaded query={settings} label="Reading the HTTPS settings" rows={2}>
          {(s) => (
            <Rise>
              <h2 className="sr-only">Certificate settings</h2>
              <HttpsForm key={choice} settings={s} initialMode={REACH_MODE[choice]} />
            </Rise>
          )}
        </Loaded>
      ) : null}
      {choice === "tunnel" ? (
        <Rise className="flex flex-col gap-4">
          <h2 className="sr-only">Tunnel</h2>
          <TunnelBlock />
        </Rise>
      ) : null}
      <StepFooter
        onBack={() => back("reaching")}
        onSkip={() => advance("reaching", "skipped")}
        skipNote={skipCost("reaching")}
        primary={
          <Button variant="primary" disabled={!canContinue} onClick={() => advance("reaching", "done")}>
            {isLast("reaching")
              ? "Finish"
              : choice === "local" && !reachedBy
                ? "Use the local network"
                : "Continue"}
          </Button>
        }
      />
    </>
  );
}
