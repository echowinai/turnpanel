# Specifications

**Container development profile (29 December 2026).** Native Linux and a dedicated Linux node in Lima on Apple silicon share the runtime described in [space-runtime §9](space-runtime.md). The [roadmap](../proposals/implementation-roadmap.md) covers setup and release gates. The packaged desktop and legacy disk images keep their existing platform rules.

> Naming note (decided 2026-10-30): the top-level container that holds people, settings, nodes and spaces is called an organization in everything people read. Code identifiers, tool names, tables and settings keys keep "workspace" so stored data and clients keep working.

These documents are the contracts TurnPanel v2 is built against. Each one is short enough to review before its code is written, and is changed in the same change as any code that departs from it.

| Spec | Covers |
|---|---|
| [Architecture](architecture.md) | The parts of the system, where each runs, and the host data layout |
| [Usage observability](usage.md) | Historical usage, immutable API estimates, rollups and privacy |
| [Job events](job-events.md) | The one format for everything a job produces |
| [Jobs](jobs.md) | Job lifecycle, approvals and questions across harnesses, behaviour when a VM or node goes away |
| [Guest agent](guest-agent.md) | The process inside every space VM and its protocol with the host |
| [VM networking](vm-networking.md) | How space VMs reach the network, the egress proxy, secret injection, previews |
| [Data schemas](data-schemas.md) | The cluster directory database and the per-space database |
| [API](api.md) | HTTP and WebSocket API, authentication, the tool registry and its first tools |
| [Base image](base-image.md) | The space VM image, disks, the space environment file, updates |
| [Backups](backups.md) | Scheduled, encrypted backups to S3-compatible stores; browsing and restoring files, spaces and whole organizations |
| [v1 migration](v1-migration.md) | Every piece of v1 state and what it becomes on first start |
| [Audit](audit.md) | The one append-only, tamper-evident record of every action; Activity views; export to OCSF and SIEMs |
| [Automations](automations.md) | Schedules, webhooks and events that belong to a space; who a run acts as |
| [Services](services.md) | Long-lived processes a space keeps running: restarts, start on boot, health checks, logs |
| [Interactive terminals](terminal.md) | Personal shells and job terminals: ownership, viewers, control handoff, lifecycle and transport |
| [Screens](screens.md) | The new and changed screens, including the rail of spaces |
| [Space runtime](space-runtime.md) | The host side of a space VM: `turnpanel-vmm`, libkrun, lifecycle, resources, shared folders, the fake runtime for tests |
| [Space migration](space-migration.md) | Copying a space into a new one (another runtime, node or resources): what comes along, what stays behind |
| [Harnesses](harnesses.md) | pi over RPC, ACP and Claude Code adapters, installs and sign-in per space, permission modes, `turnpanel connect` |
| [Identity](identity.md) | Better Auth, the owner, invites, sign-in methods by origin, sessions, recovery, SMTP |
| [Reaching the organization](reaching.md) | Listeners, HTTPS, trusted proxies, the front door, the tunnel |
| [Cluster](cluster.md) | Discovery, pairing, the Raft directory, node links, routing, space moves and backups |
| [Organization move](migration.md) | Moving an organization to another machine: states, the transfer engine, undo |
| [Models](models.md) | The model manager, memory planner, cluster model endpoint, hosted models, the one picker |
| [Memory and skills](memory-and-skills.md) | File formats, the watcher and index, search, `skills.edit`, revisions, the curator |
| [Secrets](secrets.md) | Owners, precedence, write-only rules, encryption and keys |
| [Integrations](integrations.md) | Per-space connections to MCP servers, hubs and services, reached through the registry |
| [Web search and fetching](web.md) | `web.search` through the TurnPanel add-on or a bring-your-own key, and `web.fetch` |
| [Agent browser](browser.md) | Chromium in the space VM, profiles, live view, taking control, handoff, browser tools |
| [Apps](apps.md) | The app runtime and SDK, capabilities, building with any harness, per-app SQLite |
| [Surfaces](surfaces.md) | The one in-chat UI format: inline tags, `ui.show`, trusted units |
| [Actions](actions.md) | One registry of pages and dialogs: the palette, `<action>` buttons from agents, `actions.list` and `actions.run` |
| [Director](director.md) | Each organization admin's personal agent: its principal, which tools it may call, confirmations, waking, approvals, budget |
| [Notifications](notifications.md) | Types, channels (in app, Web Push, email), who receives what |
| [Voice](voice.md) | Local Director speech and per-person voice settings |
| [Director voice across the app](director-voice.md) | Persistent local session, proactive spoken alerts and on-screen decisions |
| [Extensions](extensions.md) | Extension packages, installing into a space, the marketplace |
| [CLI](cli.md) | The `turnpanel` CLI: generated tool commands, host commands, sign-in, output |
| [Distribution](distribution.md) | Linux/Mac server artifacts, installation, updates, signing and licences |
| [Configuration and air gap](config-and-air-gap.md) | Settings sources, every outside call, the account connection, telemetry, air-gapped mode |
| [The TurnPanel add-on](addon.md) | The closed-source program that holds every call to TurnPanel's services, its manager and its local socket protocol |
| [Health](health.md) | Health checks, local logs, reporting a problem |
| [Editions](editions.md) | Server Edition, Cloud and Enterprise in code; the edition module; extension points; the Enterprise licence |

## Shared terms

- **Organization:** everything one team runs: its people, spaces and machines. Also called a **cluster** when it spans more than one machine.
- **Node:** one TurnPanel install on one machine.
- **Space:** a unit of work with its own people, files, memory, skills, apps, automations and jobs. It lives on its **home node** and is one of four kinds (`kind`): a **regular space** is a libkrun VM; the **Super Space**, **local spaces** and **Director spaces** (director.md §2) have no VM and run directly on the host.
- **Super Space:** the one space per node that runs directly on the host, for admins only. People see it as **Computer** (decided 2026-10-26): it is named "Computer", or "Computer on <node>" when several nodes each have one, and drawn with a computer icon unless someone gives it another. "Super Space" stays the specs' and the code's name for the kind (`kind: "super"`). A deployment can close it to everyone (`host_access = false`, space-runtime.md §8), as TurnPanel Cloud does.
- **Local space** (`kind: "local"`, decided 2026-10-26): a space that runs directly on its node's host like the Super Space, with no sandbox, but is otherwise like a regular space: several may exist, each has folders of its own, sits among the spaces on the rail and can be deleted. Only organization admins may create one or be in one (identity.md §2). "Runs on the host" means the Super Space or a local space (`runsOnHost` in `packages/api`).
- **Job:** one conversation with one harness, in one space.
- **Harness:** the agent program that runs a job: pi (built in), Claude Code, Codex, OpenCode, Cursor and others.
- **Registry:** the single list of tools TurnPanel offers, served to every caller (harnesses over MCP, programs through the CLI, apps through the app SDK, people through API keys).
- **Broker:** the one component that decides whether a caller may do something.
- **Director:** an organization admin's personal agent, which uses TurnPanel for them with exactly their rights, from a Director space on the host (director.md).

## Platforms

| | macOS (Apple silicon) | Linux x64/arm64 |
|---|---|---|
| Delivered as | Headless tarball, launchd user service | Tarball/systemd, Docker, system extension |
| Regular spaces | libkrun VMs | libkrun VMs with KVM, or containers |
| Super Space and local spaces | Yes | Yes |
| Web UI and external inference | Yes | Yes |

Personal is available on Apple-silicon macOS, Windows x64 and Linux x86-64/ARM64, shipped through manual Personal release dispatches only. Local Director speech is available after [worker setup](local-voice-setup.md) on supported Mac and Linux hosts. Local chat hosting is removed and vector memory and an embedding-only llama.cpp runtime remain.

Intel Macs are not a target: no release is built for them. A build from source still starts on one, without VMs (`intel_mac`, space-runtime.md §6).

## Identifiers

All ids are prefixed ULIDs, so they sort by creation time and say what they are: `wsp_` (organization), `node_`, `spc_`, `job_`, `evt_`, `usr_` (person), `key_` (API key), `sec_` (secret), `app_`, `aut_` (automation), `svc_` (service), `mdl_` (model), `prv_` (model provider), `snp_` (snapshot), `apr_` (approval, question or request), `aud_` (audit event), `run_` (program or automation run), `msg_` (message), `trn_` (turn), `inv_` (invitation), `ntf_` (notification), `int_` (integration), `blb_` (blob), `psh_` (push subscription), `skl_` (skill), `rev_` (skill revision), `srf_` (surface), `vsn_` (voice session), `rpt_` (problem report), `rst_` (a restore from a backup, backups.md §7).

## Conventions in these specs

- Types are written in TypeScript notation; `packages/api` holds the zod schemas they describe.
- "Must" is a requirement; "should" is the default that needs a reason to change.
