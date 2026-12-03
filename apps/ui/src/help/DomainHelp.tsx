import type { ReactNode } from "react";
import { useSearchParams } from "react-router";
import { OnboardingShell, Rise, StepHeading } from "../design/onboarding";

/** The part of a domain that goes in the DNS record's name: `turnpanel` for turnpanel.example.org, `@` for example.org. */
function recordName(domain: string): string {
  const labels = domain.split(".").filter(Boolean);
  return labels.length > 2 ? labels.slice(0, -2).join(".") : "@";
}

const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-2">
    <h2 className="text-body font-semibold">
      {n}. {title}
    </h2>
    <div className="flex flex-col gap-2 text-ui text-ink-muted">{children}</div>
  </section>
);

const Code = ({ children }: { children: ReactNode }) => (
  <code className="rounded-xs bg-well px-1.5 py-0.5 font-mono text-ui text-ink">{children}</code>
);

const PROVIDERS: { name: string; where: string }[] = [
  {
    name: "Cloudflare",
    where:
      "DNS, Records, Add record. Set Proxy status to DNS only (the grey cloud), so the certificate can be issued to this server.",
  },
  { name: "Namecheap", where: "Domain List, Manage, Advanced DNS, Add new record, A Record." },
  { name: "GoDaddy", where: "My Products, the domain's DNS, Add new record, type A." },
  { name: "Porkbun", where: "Domain Management, DNS, then add a record of type A." },
  { name: "Amazon Route 53", where: "Hosted zones, the domain, Create record, type A." },
  { name: "Squarespace Domains", where: "The domain's DNS settings, Custom records, Add record, type A." },
];

/**
 * How to point a domain at this server (screens.md section 3, Reaching it). Linked from the domain form with the
 * domain and the server's address filled in; it reads them from the address, so it works on its own too.
 */
export function DomainHelp() {
  const [params] = useSearchParams();
  const domain = params.get("domain")?.trim() || "turnpanel.example.org";
  const ip = params.get("ip")?.trim() || "";
  const v6 = ip.includes(":");
  const shownIp = ip || "203.0.113.10";
  return (
    <OnboardingShell
      pageKey="domain-help"
      brand={{
        headline: "Your own address.",
        text: "A name you own, pointed at this server, with a certificate TurnPanel's web server gets for it.",
      }}
    >
      <StepHeading
        title="Point your domain at this server"
        intro="A DNS record tells the internet which server a name belongs to. You add it where you bought the domain, once."
      />
      <Rise className="flex flex-col gap-6">
        <Step n={1} title="Find the server's public IP address">
          {ip ? (
            <p>
              This server's address is <Code>{ip}</Code>.
            </p>
          ) : (
            <p>
              It's in your hosting provider's console, next to the server (often called the public or external
              IPv4 address). On the server, <Code>curl -4 ifconfig.me</Code> also prints it.
            </p>
          )}
        </Step>
        <Step n={2} title={`Add ${v6 ? "an AAAA" : "an A"} record`}>
          <p>In your domain's DNS settings, add a record with:</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md bg-well p-4">
            <dt className="text-ink-subtle">Type</dt>
            <dd>
              <Code>{v6 ? "AAAA" : "A"}</Code>
            </dd>
            <dt className="text-ink-subtle">Name (or Host)</dt>
            <dd>
              <Code>{recordName(domain)}</Code>{" "}
              {recordName(domain) === "@" ? "(the domain itself)" : `(for ${domain})`}
            </dd>
            <dt className="text-ink-subtle">Value (or Points to)</dt>
            <dd>
              <Code>{shownIp}</Code>
            </dd>
            <dt className="text-ink-subtle">TTL</dt>
            <dd>Automatic, or 5 minutes</dd>
          </dl>
          <p>Where that is, at a few common providers:</p>
          <ul className="flex flex-col gap-1">
            {PROVIDERS.map((p) => (
              <li key={p.name}>
                <span className="font-medium text-ink">{p.name}:</span> {p.where}
              </li>
            ))}
          </ul>
        </Step>
        <Step n={3} title="Open ports 80 and 443">
          <p>
            The certificate is checked over port 80 and the organization is served on 443. Allow both in the
            server's firewall and in your provider's firewall or security group. With ufw:{" "}
            <Code>sudo ufw allow 80,443/tcp</Code>
          </p>
        </Step>
        <Step n={4} title="Check it, then save the domain">
          <p>
            <Code>dig +short {domain}</Code> should print <Code>{shownIp}</Code>. A new record usually shows
            within a few minutes, sometimes longer. Then save the domain in TurnPanel: the certificate follows
            within a minute, and the organization is at <Code>https://{domain}</Code>.
          </p>
        </Step>
      </Rise>
    </OnboardingShell>
  );
}
