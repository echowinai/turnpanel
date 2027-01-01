# Telemetry

What TurnPanel sends about how it is used, and when (docs/specs/config-and-air-gap.md section 5). This is the full list; Settings > Privacy and security and the last page of setup show what this organization would send.

## When anything is sent

- **Off by default.** An admin turns it on with the optional switch on the last page of setup, or in Settings > Privacy and security. While it is off, nothing is counted or queued.
- **Turning it off drops what is waiting**, so turning it on again sends none of it. A batch already on its way can't be recalled.
- **Never** while air-gapped mode is on or `DO_NOT_TRACK=1` is set on the server.
- **Official builds** send through the TurnPanel add-on to TurnPanel. A build from source has no add-on and sends nothing, unless `telemetry_collector` names a collector of your own, which receives the same batches.
- **Anonymous** unless the organization is connected to a TurnPanel account, the account allows it, and `telemetry_link` is on; then the batch carries the account's token so TurnPanel can tell which account it came from. A collector of your own never receives the token.

## What a batch looks like

```json
{
  "installId": "32 random hex characters, made once per node and kept in <data>/node/telemetry-id",
  "build": { "version": "0.0.0-nightly.84", "edition": "community", "os": "linux", "arch": "x64" },
  "events": [{ "name": "workspace.size", "at": "2026-11-13T09:00:00.000Z", "props": { "spaces": "2-5", "people": "1", "nodes": "1" } }]
}
```

The `workspace.*` events are made when the server starts and once a day after that, so after telemetry is turned on the first of them can take up to a day. Batches go every 5 minutes, at most 500 events each. If one can't be delivered it is kept and tried again (at most 2,000 events are kept; the oldest go first).

## The events

| Event | When | Props |
|---|---|---|
| `workspace.started` | When the server starts with telemetry on, and once a day while it runs | `version`, `platform`, `arch`, `vmCapable` (whether this machine can run space VMs) |
| `workspace.size` | With `workspace.started` | `spaces`, `people`, `nodes`, each a bucket: `1`, `2-5`, `6-20` or `21+` |
| `workspace.harnesses` | With `workspace.started` | `kinds`: which of TurnPanel's harnesses are installed in any space this node hosts, by id (for example `pi`, `claude-code`); `pi` comes with TurnPanel, so it is always listed. Spaces on other nodes are not looked at |
| `space.created` | A space is created | none |
| `job.started` | A job is started | none |
| `onboarding.step` | An admin finishes, skips or reopens a first-run setup page | `step` (the page, such as `first-space` or `invite`), `outcome` (`done`, `skipped` or `reopened`); nothing typed on the page |

## Never sent

Prompts, messages and transcripts; file contents and file names; secret values; people's names and email addresses; search queries and URLs; IP addresses (TurnPanel's collector doesn't record them).

## Not telemetry

These happen whether or not telemetry is on, because they are how TurnPanel works, and they carry no install id:

- **Update checks** read the release channel's manifest from the release bucket (Settings > Updates turns them off). TurnPanel counts these requests by path, as any web server would, to see how many installs check for each channel and version.
- **Downloads** from TurnPanel's website are counted by platform and version, with no identifier.
- **The add-on's manifest and base images** are fetched from the same bucket when they are needed.
