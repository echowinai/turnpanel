# Health, logs and reporting a problem

One **Health** page replaces v1's Diagnostics and Maintenance pages: the same kind of checks, one place to look, plus local logs and a redacted problem report.

## 1. Checks

A check is a pure function from collected facts to a result, as in v1's `diagnostics-rules.ts`:

```ts
interface HealthCheck {
  id: string;                     // stable: "node.disk_free", "space.vm_running"
  scope: "node" | "space" | "workspace";
  status: "pass" | "info" | "warn" | "critical" | "unknown";
  title: string;                  // what was checked
  detail: string;                 // what was found, in plain words
  fix?: { label: string; route?: string; command?: string };   // the next step
}
```

| Area | Checks |
|---|---|
| **Node** | Disk free and the space's sparse disk growth; memory pressure; virtualisation available (`/dev/kvm`, the hypervisor entitlement); host full-disk encryption on; clock in sync; the service running unattended |
| **Reaching** | Listeners bound; HTTPS certificate valid and renewal working; public URL reachable from outside (opt-in check through the config module); trusted proxies sane; the tunnel's status |
| **Cluster** | Each node reachable, versions compatible, directory leader elected, replication lag, backups recent |
| **Spaces** | Each VM running or stopped on purpose; guest agent responding; base image current; environment file applies cleanly; egress proxy up; disk quota |
| **Models** | Engines running; models loaded as planned; downloads stuck; the cluster model endpoint answering |
| **Integrations and account** | Connections needing re-authorization; account readout fresh; email sending (`workspace.mail`: SMTP reachable, or with `mail_transport = turnpanel` TurnPanel's mail bridge available, its allowance not used up and not refused, notifications.md §3); somebody able to sign in (`workspace.sign_in`: `critical` when none of `sign_in_methods` can be used right now, such as only `turnpanel` while Sign in with TurnPanel is unavailable, with `turnpanel signin-link <email>` as the way back in, identity.md §3); the TurnPanel add-on (`node.addon`, addon.md): `pass` when the signed add-on runs, `info` when the build has none or air-gapped mode stopped it, `warn` while an unsigned one from `addon_path` runs, when an official build refused `addon_path`, when an update failed, or when it stopped after crashing |
| **Audit** | Chain verifies; seals replicating; streams delivering (Enterprise) |

Check ids are stable (`node.disk_free`, `node.data_permissions`, `node.secret_key`, `node.audit_writable`, `node.audit_chain`, `node.clock`, `node.https_certificate`, `node.virtualisation`, `space.vm_running` per space, `node.model_engine`, `workspace.mail`, `workspace.sign_in`, `node.addon`, `workspace.air_gap`, `workspace.backups` (backups.md §6: per target, `pass` while the newest good restore point is younger than twice the schedule's interval, `warn` up to four times, `critical` beyond, `info` with no target); `workspace.mail` was `workspace.smtp` until 2026-11-11, when the mail bridge made it about email in general). A status is `pass`, `info` (worth knowing, not a problem), `warn`, `critical` or `unknown`; the overall status is the worst of them, ignoring `info`. The audit chain is verified at most every 10 minutes unless asked for. SMTP reachability is a TCP connect to the configured server, made only when SMTP is the transport. Checks run every 5 minutes and on demand. A check that goes `critical` notifies organization admins (notifications.md, type `system`). Space admins see their spaces' checks; organization admins see all.

The scheduled and ordinary on-demand checks return immediately from the audit cache while verification runs (audit.md §5.1). `node.audit_chain` reports progress and the previous completion time, mode and counts when available. Pending or stale success is `unknown`. A chain break or failed worker is `critical` until a full check succeeds. A successful incremental result covers the verified prefix and newly checked suffix. The check detail distinguishes it from a full pass. This prevents long historical reads from delaying unrelated checks. Doctor and CLI report await full verification.

## 2. The page

- **Organization → Health:** overall status, then checks grouped by area with failing ones first, each with its fix. Facts (version, OS, CPU, memory, GPU, node list) in a side panel.
- **Space → Runtime** shows the same checks for that space only.
- `turnpanel doctor` prints the same checks (cli.md §3).

## 3. Logs

- **Local only.** Written per node, never sent anywhere automatically: the server, each space's `turnpanel-vmm` and guest agent, harness processes, engines, the add-on manager and the TurnPanel add-on (`<data>/node/logs/addon.log`).
- Structured JSON lines with time, level, component, space and job ids, in `<data>/node/logs/<component>.log`, rotated at 10 MB with 10 files kept per component (`.log`, `.log.1` to `.log.9`). Each space's VM console goes to its own file, `<data>/node/logs/spaces/<spaceId>/vm-console.log`. The level comes from the `log_level` setting.
- Redacted at write time: secret values, tokens and `Authorization` headers never reach a log (the same redactor as job events, job-events.md §5, plus a pattern backstop for headers and common key formats, and any structured field named like a token or password).
- Viewed on the Health page (organization admins) and the space's Runtime page (space admins), filtered by component and level, live-tailing over the stream, and with `turnpanel logs`. In Docker, the server's log also goes to stdout.
- Logs are diagnostics, not the record: who did what is in the audit log (audit.md), not here.

## 4. Report a problem

1. A person opens **Report a problem** (Health page, organization menu, or `turnpanel report`) and describes it.
2. TurnPanel builds a bundle: the description, health check results, facts, the last 24 hours of logs for the chosen scope, versions and the redacted configuration (addresses, names and secrets replaced by whether they are set). Never job content, files, memory or secrets. The bundle is a folder of plain files in `<data>/node/reports/<reportId>/` (`description.txt`, `checks.json`, `versions.json`, `config.json`, `logs/<component>.jsonl`, `report.json`), so the person can open every file before anything leaves. A report for one space holds only that space's checks and log lines.
3. The person **reviews the bundle's contents** in a file list before anything leaves.
4. They choose: **save the file**, **open a GitHub issue** (prefilled; the bundle is attached by the person, never uploaded by TurnPanel), or **send to TurnPanel support**, which is the `supportReports` endpoint (config-and-air-gap.md §2): off unless Cloud or an official build sets it (or `TURNPANEL_SUPPORT_REPORTS` is a URL), and off in air-gapped mode. The tool says why it can't send in plain words. Through the add-on the answer carries a reference, shown as "Sent. Reference TP-1234." (`health.report` returns it as `reference`; a direct send has none). A `support_reports` URL wins over the add-on, and `off` wins over both.

## 5. Developer pages

`/developer` and its pages (cache, component gallery, debug feed) are compiled into development builds only, not shipped behind an easter egg.

## 6. Tools

`health.checks { space? }`, `health.logs { space?, component?, level, limit, since? }` and `health.report { action: create | send }`. With a `space` they need `space_admin` of that space; without one, `workspace_admin`. The broker enforces the second; for the first the handler checks that the caller administers the space and that a key covers it, because an organization-scope tool's space-level class is open to everyone at the broker.

## 7. Audit

`health.report_created` and `health.report_sent` (destination, never contents).
