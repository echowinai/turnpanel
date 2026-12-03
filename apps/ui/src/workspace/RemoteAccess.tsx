import { useQueryClient } from "@tanstack/react-query";
import { accountTools } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { usePrimaryAddress } from "../api/public-address";
import type { ToolOutput } from "../api/tools";
import { usePersonalAccess } from "../auth/turnpanel";
import { Button, field } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import {
  Callout,
  ConfirmDialog,
  Group,
  Labeled,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  Switch,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { type DotLook, StatusDot } from "../design/status-dot";
import { ConnectFlow } from "./Account";
import { RemoteAccessCheckout } from "./RemoteAccessCheckout";
import { ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";

const TUNNEL_DOT: Record<ToolOutput<"tunnel.status">["state"], DotLook> = {
  off: "off",
  downloading: "running",
  starting: "running",
  connected: "ok",
  disconnected: "attention",
  error: "failed",
  not_front_door: "none",
};
const TUNNEL_WORDS: Record<ToolOutput<"tunnel.status">["state"], string> = {
  off: "Off",
  downloading: "Getting ready",
  starting: "Starting",
  connected: "On",
  disconnected: "Not connected",
  error: "Problem",
  not_front_door: "Runs on the front door node",
};

/** The address as a link: the tunnel hands back a bare host name. */
const addressUrl = (address: string) => (/^https?:\/\//.test(address) ? address : `https://${address}`);

/** What a name check says while someone types: nothing yet, checking, or the answer. */
type NameCheck =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; hostname: string | null }
  | { state: "bad"; reason: string };

/** Asks whether `name` is free, 300 ms after the last keystroke. */
function useNameCheck(name: string, enabled: boolean): NameCheck {
  const [check, setCheck] = useState<NameCheck>({ state: "idle" });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const returned = () => {
      if (document.visibilityState === "visible") setRevision((value) => value + 1);
    };
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [enabled]);
  const checkName = useToolMutation("tunnel.checkName");
  const { mutateAsync } = checkName;
  useEffect(() => {
    const value = name.trim().toLowerCase();
    if (!enabled || value.length < 3) {
      setCheck({ state: "idle" });
      return;
    }
    setCheck({ state: "checking" });
    let live = true;
    const timer = setTimeout(() => {
      mutateAsync({ name: value })
        .then((r) => {
          if (live)
            setCheck(
              r.available
                ? { state: "ok", hostname: r.hostname }
                : { state: "bad", reason: r.reason ?? "That name can't be used." },
            );
        })
        .catch((e: Error) => {
          if (live) setCheck({ state: "bad", reason: e.message });
        });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [name, enabled, mutateAsync, revision]);
  return check;
}

/** The address a name makes, from the last check (core never spells the tunnel's domain itself). */
const domainOf = (check: NameCheck, name: string): string | null =>
  check.state === "ok" && check.hostname?.startsWith(`${name}.`) ? check.hostname.slice(name.length) : null;

/** A name field that checks as you type and says what the address will be. */
function NameField({
  label,
  name,
  onChange,
  check,
}: {
  label: string;
  name: string;
  onChange: (v: string) => void;
  check: NameCheck;
}) {
  return (
    <Labeled
      label={label}
      hint={
        check.state === "ok"
          ? `Free: ${check.hostname ?? name.trim().toLowerCase()}`
          : check.state === "checking"
            ? "Checking."
            : "3 to 63 lowercase letters, digits and hyphens."
      }
      error={check.state === "bad" ? check.reason : null}
    >
      <span className="flex items-center gap-2">
        <input
          className={`${field} min-w-0 flex-1 font-mono`}
          value={name}
          onChange={(e) => onChange(e.target.value)}
          aria-label={label}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={63}
        />
        {domainOf(check, name.trim().toLowerCase()) ? (
          <span className="shrink-0 font-mono text-ui text-ink-muted">
            {domainOf(check, name.trim().toLowerCase())}
          </span>
        ) : null}
      </span>
    </Labeled>
  );
}

/**
 * The tunnel as one card (screens.md section 7): an address for each installation under the account subscription, that an admin
 * picks here (checked as they type), then an on/off switch, the address with Copy and Open, Change and Release, and
 * its state in words. People can connect their account and reach checkout here. On a TurnPanel Cloud computer the name
 * is the computer's and is changed in the TurnPanel account.
 */
export function TunnelBlock() {
  const can = useCan();
  const client = useQueryClient();
  const status = useTool("tunnel.status", {}, { refetchInterval: 5000 });
  const account = useTool("account.get", {});
  // Personal is one person's instance; Server is an organization.
  const place = usePersonalAccess().personal ? "computer" : "organization";
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const done = () => {
    setEditing(false);
    setReleasing(false);
    setName(null);
    void client.invalidateQueries({ queryKey: ["tool", "tunnel.status"] });
    void client.invalidateQueries({ queryKey: ["tool", "reaching.address"] });
  };
  const enable = useToolMutation("tunnel.enable", { onSuccess: done });
  const disable = useToolMutation("tunnel.disable", { onSuccess: done });
  const claim = useToolMutation("tunnel.claim", { onSuccess: done });
  const rename = useToolMutation("tunnel.rename", { onSuccess: done });
  const release = useToolMutation("tunnel.release", { onSuccess: done });
  const t = status.data;
  const addonMissing = t?.reason === accountTools.ADDON_MISSING;
  const notConnected = !addonMissing && account.data?.connected === false;
  const subscriptionRequired = account.data?.features.tunnel?.reason === "subscription_required";
  const purchaseUrl = account.data?.features.tunnel?.purchaseUrl;
  const usable =
    !subscriptionRequired && t !== undefined && !addonMissing && !notConnected && (t.available || t.enabled);
  const editable = usable && t.nameEditable !== false && can("tunnel.claim");
  const picking = editable && !t.address;
  const typed = name ?? (picking ? (t?.suggestedName ?? "") : (t?.name ?? ""));
  const check = useNameCheck(typed, picking || editing);
  const busy =
    enable.isPending || disable.isPending || claim.isPending || rename.isPending || release.isPending;

  return (
    <Group title="Remote access">
      {purchaseUrl && !subscriptionRequired && !notConnected ? (
        <a className={buttonLinkClass("neutral")} href={purchaseUrl} target="_blank" rel="noreferrer">
          Manage machines and billing
        </a>
      ) : null}
      <SettingsList label="Remote access">
        {t ? (
          <SettingRow
            label={`Reach this ${place} from anywhere`}
            hint={
              addonMissing
                ? accountTools.ADDON_MISSING
                : notConnected
                  ? "Connect a TurnPanel account, then add remote access for $8/month."
                  : t.nameEditable === false
                    ? "Tunnel access is managed for this computer. Cloud access is included with its machine."
                    : subscriptionRequired
                      ? "Use TurnPanel from anywhere. $8/month includes three machines, each with its own address. Additional machines are $2/month."
                      : t.address
                        ? "Open this address from your phone or another browser to reach this computer."
                        : "Your account includes remote access. Choose a unique address for this computer."
            }
          >
            {usable && (t.address || t.managed) ? (
              <>
                <span className="flex items-center gap-2 text-ui text-ink-muted">
                  <StatusDot look={TUNNEL_DOT[t.state]} small />
                  {TUNNEL_WORDS[t.state]}
                </span>
                <Switch
                  label="Remote access"
                  checked={t.enabled}
                  disabled={t.managed === true || !can("tunnel.enable") || busy}
                  onCheckedChange={(on) => (on ? enable.mutate({}) : disable.mutate({}))}
                />
              </>
            ) : notConnected ? (
              can("account.connect") ? (
                <ConnectFlow startLabel="Enable remote access" />
              ) : null
            ) : subscriptionRequired ? (
              <RemoteAccessCheckout purchaseUrl={purchaseUrl} />
            ) : null}
          </SettingRow>
        ) : (
          <SettingRow label={`Reach this ${place} from anywhere`} hint="Checking the tunnel." />
        )}
        {picking ? (
          <li className="flex flex-col gap-3 px-1 py-3">
            <NameField label="Pick your address" name={typed} onChange={setName} check={check} />
            <div>
              <Button
                variant="primary"
                disabled={check.state !== "ok" || busy}
                onClick={() => claim.mutate({ name: typed.trim().toLowerCase() })}
              >
                {claim.isPending ? "Claiming" : "Use this address"}
              </Button>
            </div>
          </li>
        ) : null}
        {usable && t.address && !editing ? (
          <li className="flex min-w-0 flex-col gap-2 px-4 py-3">
            <span className="text-ui font-medium">Address</span>
            <span className="break-all font-mono text-ui">{t.address}</span>
            {t.nameEditable === false ? (
              <p className="text-micro text-ink-subtle">
                Managed by TurnPanel Cloud. Change it on the computer's page in your TurnPanel account.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="neutral"
                onClick={() => {
                  void writeClipboard(t.address as string);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
              <a
                className={buttonLinkClass("neutral", "sm")}
                href={addressUrl(t.address)}
                target="_blank"
                rel="noreferrer noopener"
              >
                Open
              </a>
              {editable ? (
                <>
                  <Button size="sm" variant="neutral" disabled={busy} onClick={() => setEditing(true)}>
                    Change
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="!text-error-ink"
                    disabled={busy}
                    onClick={() => setReleasing(true)}
                  >
                    Release
                  </Button>
                </>
              ) : null}
            </div>
          </li>
        ) : null}
        {editing && t?.address ? (
          <li className="flex flex-col gap-3 px-1 py-3">
            <NameField label="New name" name={typed} onChange={setName} check={check} />
            <p className="m-0 text-micro text-ink-subtle">
              {t.address} stops working at once, and anyone may claim it afterwards.
            </p>
            <div className="flex gap-2">
              <Button
                variant="primary"
                disabled={check.state !== "ok" || typed.trim().toLowerCase() === t.name || busy}
                onClick={() => rename.mutate({ name: typed.trim().toLowerCase() })}
              >
                {rename.isPending ? "Changing" : "Change address"}
              </Button>
              <Button
                variant="neutral"
                onClick={() => {
                  setEditing(false);
                  setName(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </li>
        ) : null}
      </SettingsList>
      {t?.lastError ? (
        <p role="alert" className="text-ui text-error-ink">
          {t.lastError}
        </p>
      ) : null}
      <ConfirmDialog
        open={releasing}
        onOpenChange={setReleasing}
        title={`Release ${t?.address ?? "the address"}?`}
        confirmLabel="Release"
        danger
        pending={release.isPending}
        error={release.error}
        onConfirm={() => release.mutate({})}
      >
        The tunnel turns off and the address stops working at once. Anyone may claim the name afterwards, and
        you can pick a new one.
      </ConfirmDialog>
      <Outcome
        error={enable.error ?? disable.error ?? claim.error ?? rename.error ?? (status.error as Error | null)}
      />
    </Group>
  );
}

const HTTPS_LABELS = {
  off: "Plain HTTP on the local network",
  acme: "Your own domain, with a certificate TurnPanel gets",
  tailscale: "Tailscale certificate",
  files: "Your own certificate files",
} as const;

/** HTTPS mode and its details, with what each costs. `initialMode` lets the setup wizard open on the choice made there. */
export function HttpsForm({
  settings,
  initialMode,
}: {
  settings: Settings;
  initialMode?: Settings["https"]["mode"];
}) {
  const save = useSave();
  const h = settings.https;
  const keys = ["https_mode", "https_acme_email", "https_cert_file", "https_key_file", "public_url"];
  const locked = managedBy(settings, keys).length > 0;
  const [mode, setMode] = useState<Settings["https"]["mode"]>(initialMode ?? h.mode);
  const [domain, setDomain] = useState(h.domain ?? "");
  const [acmeEmail, setAcmeEmail] = useState(h.acmeEmail ?? "");
  const [cert, setCert] = useState(h.certFile ?? "");
  const [keyFile, setKeyFile] = useState(h.keyFile ?? "");
  return (
    <div className="flex flex-col gap-3">
      <ManagedNote settings={settings} keys={keys} />
      <form
        className="flex flex-col gap-3"
        onSubmit={(ev) => {
          ev.preventDefault();
          save.mutate(
            {
              https: {
                mode,
                ...(mode === "acme" && domain.trim() ? { domain: domain.trim() } : {}),
                ...(mode === "acme" && acmeEmail.trim() ? { acmeEmail: acmeEmail.trim() } : {}),
                ...(mode === "files" ? { certFile: cert.trim(), keyFile: keyFile.trim() } : {}),
              },
            },
            { onSuccess: (saved) => setDomain(saved.https.domain ?? "") },
          );
        }}
      >
        <Labeled label="HTTPS">
          <Select
            label="HTTPS"
            value={mode}
            onValueChange={setMode}
            disabled={locked}
            options={(Object.keys(HTTPS_LABELS) as (keyof typeof HTTPS_LABELS)[]).map((k) => ({
              value: k,
              label: HTTPS_LABELS[k],
            }))}
          />
        </Labeled>
        {mode === "acme" ? <PointDomain domain={domain.trim()} https={h} /> : null}
        {mode === "acme" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Labeled
              label="Domain"
              hint="A name you own, such as turnpanel.example.org. It is also the passkey domain."
            >
              <input
                className={field}
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                disabled={locked}
                required
              />
            </Labeled>
            <Labeled label="Contact email for Let's Encrypt">
              <input
                className={field}
                type="email"
                value={acmeEmail}
                onChange={(e) => setAcmeEmail(e.target.value)}
                disabled={locked}
              />
            </Labeled>
          </div>
        ) : null}
        {mode === "files" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Labeled label="Certificate file (PEM chain)">
              <input
                className={field}
                value={cert}
                onChange={(e) => setCert(e.target.value)}
                disabled={locked}
                required
              />
            </Labeled>
            <Labeled label="Private key file (PEM)">
              <input
                className={field}
                value={keyFile}
                onChange={(e) => setKeyFile(e.target.value)}
                disabled={locked}
                required
              />
            </Labeled>
          </div>
        ) : null}
        {mode === "off" ? (
          <Callout tone="warning" title="Plain HTTP has costs">
            Traffic isn't encrypted, so passwords cross the network readable, passkeys don't work and sessions
            are shorter. Use it on a network you trust.
          </Callout>
        ) : null}
        {!locked ? (
          <Button type="submit" variant="tonal" className="self-start" disabled={save.isPending}>
            {save.isPending ? "Applying" : "Apply"}
          </Button>
        ) : null}
      </form>
      <Outcome
        error={save.error}
        done={save.isSuccess ? "Applied. The certificate provider was restarted." : undefined}
      />
      {h.status.domain || h.status.notAfter ? (
        <p className="text-ui text-ink-muted">
          {h.status.domain ? `Serving a certificate for ${h.status.domain}. ` : ""}
          {h.status.notAfter ? `It expires on ${new Date(h.status.notAfter).toLocaleDateString()}. ` : ""}
        </p>
      ) : null}
      {h.status.lastError ? (
        <p role="alert" className="text-ui text-error-ink">
          {h.status.lastError}
        </p>
      ) : h.mode === "acme" && !h.status.notAfter && h.status.notes[0] ? (
        // Getting the first certificate takes a moment; that is progress, not an error.
        <p role="status" className="text-ui text-ink-muted">
          {h.status.notes[0]}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What a domain needs before it is saved (reaching.md section 2): a DNS record pointing at this server, and with
 * TurnPanel's web server in front, ports 80 and 443 open. Links to the step-by-step page with both filled in.
 */
function PointDomain({ domain, https }: { domain: string; https: Settings["https"] }) {
  const ip = https.addresses.find((a) => !a.includes(":")) ?? https.addresses[0];
  const help = `/help/domain?${new URLSearchParams({ ...(domain ? { domain } : {}), ...(ip ? { ip } : {}) })}`;
  return (
    <Callout tone="info" title="First, point the domain at this server">
      {ip ? (
        <>
          Add {ip.includes(":") ? "an AAAA" : "an A"} record for {domain || "your domain"} to{" "}
          <span className="font-mono text-ink">{ip}</span>
          {https.addresses.length > 1
            ? ` (this server also has ${https.addresses.filter((a) => a !== ip).join(", ")})`
            : ""}
          .
        </>
      ) : (
        <>
          Add an A record for {domain || "your domain"} to this server's public IP address, from your hosting
          provider's console.
        </>
      )}
      {https.front ? " Ports 80 and 443 must be open." : ""}{" "}
      <a className="font-medium text-splash-ink underline" href={help} target="_blank" rel="noreferrer">
        How to add the DNS record
      </a>
    </Callout>
  );
}

const ADDRESS_WHY = {
  domain: "Your own domain is set, so links and copied addresses use it.",
  tunnel: "The tunnel serves this address for links and integration sign-in.",
  local:
    "Links use this computer's local address. Turn on the tunnel or add a domain to reach it from outside.",
} as const;

/** The address people are given in links and copied addresses, and which of the three it comes from (reaching.md section 3.1). */
export function AddressBlock() {
  const address = usePrimaryAddress();
  const a = address.data;
  const can = useCan();
  const client = useQueryClient();
  const choose = useToolMutation("reaching.setAddress", {
    onSuccess: () => client.invalidateQueries({ queryKey: ["tool", "reaching.address"] }),
  });
  return (
    <Group title="Address">
      <SettingsList label="Address">
        <SettingRow
          label="People reach this organization at"
          hint={a ? ADDRESS_WHY[a.source] : "Checking the address."}
        >
          {a && (a.options?.length ?? 0) > 1 && can("reaching.setAddress") ? (
            <Select
              label="Primary address"
              value={a.url}
              options={a.options.map(({ url }) => ({ value: url, label: url }))}
              onValueChange={(url) => choose.mutate({ url })}
              disabled={choose.isPending}
            />
          ) : a ? (
            <span className="min-w-0 break-all font-mono text-ui">{a.url}</span>
          ) : null}
        </SettingRow>
      </SettingsList>
      <Outcome error={choose.error ?? (address.error as Error | null)} />
    </Group>
  );
}

/** Settings > Remote access: the address in use, the tunnel, then the workspace's own domain and HTTPS. */
const DOMAIN_WORDS: Record<ToolOutput<"tunnel.domains.list">["domains"][number]["state"], string> = {
  awaiting_payment: "Not paid for yet",
  pending: "Setting up: checking DNS and issuing the certificate",
  active: "Active",
  failed: "Needs attention",
};
const DOMAIN_DOT: Record<ToolOutput<"tunnel.domains.list">["domains"][number]["state"], DotLook> = {
  awaiting_payment: "attention",
  pending: "running",
  active: "ok",
  failed: "failed",
};

/**
 * The organization's own domains on the tunnel (reaching.md section 4): add one, see the DNS records to set (the
 * CNAME to the tunnel's address, and any TXT the certificate needs), pay for it ($1 a month, on TurnPanel's site,
 * whose address comes from the add-on), and remove it. Shown once the tunnel has an address.
 */
export function DomainsBlock() {
  const can = useCan();
  const client = useQueryClient();
  const status = useTool("tunnel.status", {});
  const hasAddress = Boolean(status.data?.address);
  const list = useTool("tunnel.domains.list", {}, { enabled: hasAddress, refetchInterval: 30_000 });
  const [hostname, setHostname] = useState("");
  const done = () => {
    setHostname("");
    void client.invalidateQueries({ queryKey: ["tool", "tunnel.domains.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "reaching.address"] });
  };
  const add = useToolMutation("tunnel.domains.add", { onSuccess: done });
  const remove = useToolMutation("tunnel.domains.remove", { onSettled: done });
  if (!hasAddress || !can("tunnel.domains.add")) return null;
  const domains = list.data?.domains ?? [];
  const payUrl = list.data?.payUrl;
  return (
    <Group
      title="Use your own domain"
      note="Open this address at a domain of yours, such as app.example.com, with HTTPS. $1 a month for each domain."
    >
      {domains.length > 0 ? (
        <SettingsList label="Your own domains">
          {domains.map((d) => (
            <li key={d.hostname} className="flex flex-col gap-2 px-1 py-3">
              <span className="flex flex-wrap items-center gap-2">
                <StatusDot look={DOMAIN_DOT[d.state]} small />
                <span className="min-w-0 flex-1 truncate font-mono text-ui">{d.hostname}</span>
                <span className="text-ui text-ink-muted">{DOMAIN_WORDS[d.state]}</span>
                {d.state === "awaiting_payment" && payUrl ? (
                  <a
                    className={buttonLinkClass("primary", "sm")}
                    href={payUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    Pay
                  </a>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate({ hostname: d.hostname })}
                >
                  Remove
                </Button>
              </span>
              {d.state !== "active" && d.records.length > 0 ? (
                <div className="flex flex-col gap-1 text-micro text-ink-muted">
                  <span>Set these at your domain's DNS provider:</span>
                  <ul
                    aria-label={`DNS records for ${d.hostname}`}
                    className="m-0 flex list-none flex-col gap-1 p-0"
                  >
                    {d.records.map((r) => (
                      <li key={`${r.type}${r.name}`} className="break-all font-mono">
                        {r.type} {r.name} → {r.value}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {d.error ? <p className="m-0 text-micro text-error-ink">{d.error}</p> : null}
            </li>
          ))}
        </SettingsList>
      ) : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (hostname.trim()) add.mutate({ hostname: hostname.trim().toLowerCase() });
        }}
      >
        <span className="min-w-0 flex-1">
          <Labeled
            label="Add a domain"
            hint="A domain or subdomain you own. You point it at this address next."
          >
            <input
              className={field}
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder="app.example.com"
              aria-label="Add a domain"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </Labeled>
        </span>
        <Button type="submit" variant="neutral" disabled={!hostname.trim() || add.isPending}>
          {add.isPending ? "Adding" : "Add"}
        </Button>
      </form>
      <Outcome error={add.error ?? remove.error ?? (list.error as Error | null)} />
    </Group>
  );
}

export function RemoteAccessSection() {
  return (
    <>
      <AddressBlock />
      <TunnelBlock />
      <WithSettings label="remote access">
        {(s) =>
          s.variant === "personal" || s.variantOverride?.configured === "personal" ? null : (
            <>
              <DomainsBlock />
              <Group
                title="Your own domain and HTTPS"
                note="For a name you own, or a certificate you already have."
              >
                <HttpsForm settings={s} />
              </Group>
            </>
          )
        }
      </WithSettings>
    </>
  );
}
