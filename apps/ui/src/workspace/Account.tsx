import { useQueryClient } from "@tanstack/react-query";
import { accountTools } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { toolKey, useApi, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { useSignInMethods } from "../auth/turnpanel";
import { Button } from "../design/button";
import {
  Callout,
  Chip,
  ConfirmDialog,
  Group,
  Loaded,
  Outcome,
  Page,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  type Tone,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { settingsPath } from "../spaces/workspace-pages";
import { RemoteAccessCheckout } from "./RemoteAccessCheckout";

type Feature = ToolOutput<"account.get">["features"]["hostedModels"];

const REASONS: Record<string, string> = {
  pro_required: "Needs a Pro plan",
  subscription_required: "Remote access subscription required",
  not_configured: "Not set up",
  limit_reached: "Limit reached",
  not_connected: "Needs an account",
  air_gap: "Off in air-gapped mode",
  unreachable: "The TurnPanel service can't be reached",
  reconnect_needed: "Connect again",
  addon_missing: "Needs the TurnPanel add-on",
};

const FEATURES: { id: keyof ToolOutput<"account.get">["features"]; label: string; words: string }[] = [
  {
    id: "tunnel",
    label: "Remote access",
    words:
      "Remote access for $8/month includes three machines, each with its own address. Additional machines are $2/month.",
  },
  {
    id: "hostedModels",
    label: "Hosted models",
    words: "Models TurnPanel runs for you, with spend limits you set.",
  },
  { id: "webSearch", label: "Web search", words: "TurnPanel's own search provider." },

  {
    id: "telemetryLink",
    label: "Account-linked telemetry",
    words: "Usage figures tied to your account, if you turn them on.",
  },
];

function featureChip(f: Feature): { word: string; tone: Tone } {
  return f.available
    ? { word: "Available", tone: "success" }
    : { word: REASONS[f.reason ?? ""] ?? "Not available", tone: "neutral" };
}

/** Once connected: whether the person looking can sign in with TurnPanel, and how to if they can't yet. */
function SignInNote() {
  const link = useTool("people.turnpanelLink", {});
  const methods = useSignInMethods();
  if (!link.data || !methods.data?.turnpanel) return null;
  return (
    <Callout tone="info">
      {link.data.linked
        ? `You can now sign in to this organization with TurnPanel, as ${link.data.email ?? "this account"}.`
        : "You can sign in to this organization with TurnPanel once you link your account from your profile."}
    </Callout>
  );
}

/**
 * The device flow: start, show the code and address, poll until connected, denied or expired. Without the
 * TurnPanel add-on, which the connection goes through, it says so in place of the button (addon.md §9).
 */
type ConnectFlowProps = { onConnected?: () => void; startLabel?: string };

export function ConnectFlow(props: ConnectFlowProps) {
  const account = useTool("account.get", {});
  if (account.data?.addon && !account.data.addon.available) {
    return <Callout tone="info">{account.data.addon.reason ?? accountTools.ADDON_MISSING}</Callout>;
  }
  return <DeviceFlow {...props} />;
}

function DeviceFlow({ onConnected, startLabel = "Connect a TurnPanel account" }: ConnectFlowProps) {
  const api = useApi();
  const client = useQueryClient();
  const connect = useToolMutation("account.connect");
  const [attempt, setAttempt] = useState<{ id: string; interval: number } | null>(null);
  const [outcome, setOutcome] = useState<"denied" | "expired" | "connected" | null>(null);
  const [pollError, setPollError] = useState<Error | null>(null);
  const pending = connect.data?.status === "pending" ? connect.data : null;

  useEffect(() => {
    if (!attempt || outcome) return;
    const timer = setInterval(async () => {
      try {
        const r = await api.callTool("account.connect", { action: "poll", attemptId: attempt.id });
        if (r.status !== "pending") {
          setOutcome(r.status);
          if (r.status === "connected") {
            void client.invalidateQueries({ queryKey: toolKey("account.get", null) });
            // Connecting links the admin who did it, which turns Sign in with TurnPanel on (identity.md section 3.1).
            void client.invalidateQueries({ queryKey: ["tool", "people.turnpanelLink"] });
            void client.invalidateQueries({ queryKey: ["sign-in", "methods"] });
            onConnected?.();
          }
        }
      } catch (e) {
        setPollError(e instanceof Error ? e : new Error("Checking the connection failed."));
      }
    }, Math.max(2, attempt.interval) * 1000);
    return () => clearInterval(timer);
  }, [api, attempt, outcome, client, onConnected]);

  if (outcome === "connected")
    return (
      <p role="status" className="text-ui text-accent-deep">
        Connected.
      </p>
    );
  return (
    <div className="flex flex-col gap-3">
      {pending ? (
        <div className="flex flex-col gap-2 rounded-md bg-well p-4">
          <p className="text-ui text-ink-muted">Open this address and enter the code.</p>
          <a
            className="break-all font-mono text-ui text-splash-ink underline"
            href={pending.verificationUriComplete ?? pending.verificationUri}
            target="_blank"
            rel="noreferrer noopener"
          >
            {pending.verificationUri}
          </a>
          <p className="font-mono text-h3 font-medium">{pending.userCode}</p>
          <p role="status" className="text-micro text-ink-subtle">
            {outcome === "denied"
              ? "The request was denied."
              : outcome === "expired"
                ? "The code expired. Start again."
                : "Waiting for you to approve it. This page checks every few seconds."}
          </p>
        </div>
      ) : null}
      {!pending || outcome ? (
        <Button
          variant="primary"
          className="self-start"
          disabled={connect.isPending}
          onClick={() => {
            setOutcome(null);
            setPollError(null);
            connect.mutate(
              { action: "start" },
              {
                onSuccess: (r) =>
                  r.status === "pending" && setAttempt({ id: r.attemptId, interval: r.interval }),
              },
            );
          }}
        >
          {connect.isPending ? "Starting" : startLabel}
        </Button>
      ) : null}
      <Outcome error={connect.error ?? pollError} />
    </div>
  );
}

export function AccountPage() {
  const account = useTool("account.get", {});
  const client = useQueryClient();
  const disconnect = useToolMutation("account.disconnect", {
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("account.get", null) }),
  });
  const [confirm, setConfirm] = useState(false);
  const connected = account.data?.connected === true;
  // The server's configuration gives the token (account_device_token_file): there is nothing to disconnect here.
  const managed = account.data?.managed === true;
  return (
    <Page
      title="Account"
      description="Optional. This organization is fully useful without one."
      actions={
        connected && !managed ? (
          <Button variant="danger" onClick={() => setConfirm(true)}>
            Disconnect
          </Button>
        ) : undefined
      }
    >
      <Loaded
        query={account}
        label="Loading the account"
        skeleton={<SettingsSkeleton label="Loading the account" rows={5} />}
      >
        {(a) =>
          a.connected ? (
            <div className="flex flex-col gap-6">
              {a.addon && !a.addon.available ? (
                <Callout tone="info">{a.addon.reason ?? accountTools.ADDON_MISSING}</Callout>
              ) : null}
              {a.stale ? (
                <Callout tone="warning">
                  The last refresh from the TurnPanel service failed, so these features come from an earlier
                  reading.
                </Callout>
              ) : null}
              <SignInNote />
              <SettingsList label="Connected account">
                <SettingRow
                  label={a.email ?? "An account"}
                  hint={a.managed ? "Connected by the server's configuration" : "Connected account"}
                >
                  <Chip tone="success">Connected</Chip>
                </SettingRow>
              </SettingsList>
              <Group title="What it enables">
                <SettingsList label="Features">
                  {FEATURES.map((f) => {
                    const chip = featureChip(a.features[f.id]);
                    return (
                      <SettingRow key={f.id} label={f.label} hint={f.words}>
                        {f.id !== "tunnel" || a.features.tunnel.reason !== "subscription_required" ? (
                          <Chip tone={chip.tone}>{chip.word}</Chip>
                        ) : null}
                        {f.id === "tunnel" &&
                        a.features.tunnel.reason === "subscription_required" &&
                        a.features.tunnel.purchaseUrl ? (
                          <RemoteAccessCheckout purchaseUrl={a.features.tunnel.purchaseUrl} />
                        ) : f.id === "tunnel" && a.features.tunnel.available ? (
                          <Link className={buttonLinkClass("primary")} to={settingsPath("remote")}>
                            Set up remote access
                          </Link>
                        ) : null}
                      </SettingRow>
                    );
                  })}
                </SettingsList>
              </Group>
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              <Group
                title="Connecting enables"
                note={
                  a.addon && !a.addon.available
                    ? undefined
                    : "Some of these need a paid plan, which is stated when you connect. Nothing is sent until you do."
                }
              >
                <SettingsList label="Features">
                  {FEATURES.map((f) => (
                    <SettingRow key={f.id} label={f.label} hint={f.words} />
                  ))}
                </SettingsList>
              </Group>
              <ConnectFlow />
            </div>
          )
        }
      </Loaded>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Disconnect this account?"
        confirmLabel="Disconnect"
        danger
        pending={disconnect.isPending}
        error={disconnect.error}
        onConfirm={() => disconnect.mutate({}, { onSuccess: () => setConfirm(false) })}
      >
        <p>
          Hosted models, web search and the tunnel stop at once and the device token is deleted. Local work is
          not affected.
        </p>
      </ConfirmDialog>
    </Page>
  );
}
