# Proposal for an agent-first TurnPanel

See the [implementation roadmap](implementation-roadmap.md) for the selected sequence, current scope and release gates. The current UI stays in place.

## Direction

Improve Director’s ability to complete tasks through the existing interface. Keep the current navigation, space rail and app locations. Start with container execution and software management, then integrate the existing desktop automation research project as an optional way to operate graphical applications.

**A user should be able to ask for a result without knowing which tools, packages, agents or settings it takes to produce it.** The user still chooses scope, grants sensitive access and can inspect, interrupt or perform the work directly.

Consider “Use Codex in Studio to turn these clips into a preview and open it in the editor.” Today a missing agent can derail delegation before work starts. In the proposed flow, Director resolves Studio, checks whether Codex can run there, installs it if authorized, and starts the job. The worker obtains the required video tools, produces the preview and verifies it. If the editor requires a desktop, the job opens the file in an authorized session and verifies the loaded document. If that session is unavailable, the user still gets the verified preview and a precise explanation of what remains.

Adopt container-only regular spaces, make the desktop and browser independently optional, and retire the separate interactive browser interface once desktop automation covers its workflows.

## Keep the current interface

Preserve the [existing screens](../specs/screens.md), including Director chat, Canvas, Work, Systems and the space-specific Home app. Keep app storage, permissions and links scoped to their spaces. Director should find and operate accessible apps across spaces using existing tools, asking for clarification when names collide or the audience is unclear.

Use the current job and approval views to show progress, blockers and verified results. Limit screen changes to controls required by new capabilities or retired runtime options. Test both Director and direct manual actions against the same workflows.

## Why an incremental overhaul

TurnPanel already has the expensive parts of this design. The [API](../specs/api.md) defines a single contract for clients, the broker checks access, [jobs](../specs/jobs.md) persist work, and [job events](../specs/job-events.md) carry progress and approvals. A rewrite would require revalidating all of that before addressing the following failures.

| Evidence in the current implementation | Change |
| --- | --- |
| [Sub-agent discovery](../../packages/api/src/tools/jobs.ts) describes missing harnesses as something the person installs. [Director guidance](../../apps/server/src/skills/builtin/turnpanel-director/references/delegation.md) suggests discussing a substitute. [Harness tools](../../packages/api/src/tools/harnesses.ts) already permit Director to install with sufficient rights. | Make availability and the next authorized action part of discovery. Try the requested agent before discussing alternatives. |
| [Environment changes](../../apps/server/src/secrets/tools.ts) update a declaration. [Runtime application](../../apps/server/src/compose/runtime.ts) runs asynchronously and skips empty lists. The [guest command](../../apps/guest-agent/internal/agent/envapply.go) adds packages. | Track what the runtime actually has. Verify both installation and removal, including removal of the last package. |
| [App installation](../../packages/api/src/tools/apps.ts) can return a capability review. Uninstall can delete the database even when files stay. | Keep the review in context, explain data loss before removal, and resume from the recorded decision. |
| [Director](../specs/director.md) runs on the host and requires an organization admin with host access. | Deliver the first workflows within current access rules. Evaluate an isolated Director for members and host-disabled deployments separately. |

These are code findings. Frequency, latency and model failure rates still need a baseline.

## Who does what

- **Director** resolves the user's intent, destination, budget and acceptable side effects. It handles routine administration directly, delegates specialist work and checks the outcome.
- **Workers** use the tools their current principal permits. They can ask Director for a specific missing prerequisite and continue when it is resolved.
- **Domain services** own the steps that have a deterministic answer, including installation, retries, verification and recovery. The registry exposes those operations to every eligible caller.
- **The UI and CLI** use the same operations. Keep direct controls for inspection, manual work, recovery and accessibility. Remove duplicate sequencing from clients once both paths pass the same tests.

A new capability is ready when an authorized agent can discover it, use it, distinguish success from pending work, and recover from expected failures without navigating a settings screen.

## How a request runs

1. **Resolve the target.** Use the current project and explicit destination. Require an unambiguous space for changes. Never fall back to Director's host space because a target is missing or restricted.
2. **Discover options.** Extend existing overview and discovery results with concise, caller-specific readiness and blockers. Return details on demand. Derive tool availability from the registry and broker. Recheck access at execution.
3. **Prepare and execute.** Let each domain service satisfy its prerequisites. Repeated requests converge on the same state. Deduplicate concurrent installs per target. Give non-repeatable actions a stable request identity and check their effects before retrying.
4. **Handle interruptions.** Expose progress through existing jobs and events. Link a pending approval to the exact change, target and requesting job. On restart, inspect actual state before resuming. Never interpret a chat reply as a formal grant.
5. **Verify and report.** Return per-target results, what changed, what was verified, and a concrete next action for each blocker. A successful tool invocation alone does not establish completion.

Use consistent meanings for unchanged, changed, running, waiting for a person, blocked and failed across domain outputs. Keep typed details in each domain. Avoid a generic executor, separate workflow database or second event stream.

## First workflows

### Make an agent ready in one or many spaces

The [harness service](../../apps/server/src/harnesses/tools.ts) provides `harnesses.ensure`. It and Director’s explicit `jobs.start` requests use the same per-space preparation. Discovery stays read-only.

- Check the space allowlist, runtime support, install rights, network settings, release channel and existing health. Preserve compatible installations. Make disruptive repairs and version changes explicit.
- Distinguish installed, signed in, permitted and ready for the requested model. A missing account should lead to the person's sign-in flow. Reuse the existing per-person credential broker.
- For “install Codex across these spaces,” resolve the target set once, authorize each independently, limit concurrency and retry only failed targets. Keep successful installations. Report unsupported, denied and sign-in-required targets separately.
- Start with existing per-space installs. If repeated downloads dominate setup time, cache verified immutable distributions per node by source, version, OS, architecture, ABI and digest. Materialize a private install per space first. Keep credentials, homes, mutable dependencies and sessions separate. Skip caching where a vendor installer cannot produce a verifiable reusable artifact.

Example result for three spaces:

| Space | Verified state | Next step |
| --- | --- | --- |
| Studio | Installed and ready | Start the requested job |
| Review | Already ready | Reuse the installation |
| Archive | Installation denied | Leave unchanged and report the policy |

### Install and remove software

Evolve [space.env](../../packages/api/src/tools/env.ts) in place. Keep the environment file as the desired package list and query the runtime for observed state. Make search, inspect, ensure and remove discoverable under the terms people use. Avoid maintaining two independent package APIs.

| Resource | Owner and completion check |
| --- | --- |
| System package | Space environment service checks installed version and persistence after restart. |
| Project dependency | Project tooling updates the project manifest and lockfile and checks the build in the intended directory. |
| Agent harness | Harness service verifies executable health, policy and account readiness. |
| TurnPanel app | App service builds, checks capabilities and verifies the installed app or exported tool. |
| Extension | Extension plan identifies origin, changes and conflicts before applying the reviewed version. |

For system removal, preview dependencies and protect base-image requirements. Distinguish removing an explicit request from removing a binary still required by another package. On failure, show the difference between requested and observed state. A stopped space may have a pending change. Recheck when it starts. Advertise support per runtime and handle host-wide changes separately with explicit scope and consent.

For apps, let Director install an existing app directly, or delegate authoring and tests when needed. Surface the capability diff once, bind approval to the reviewed manifest, and verify the deployed version. Offer disable or export when the user wants to retain data.

### Let workers request help

Use the existing job request and approval path. A worker submits a typed need, reason and target tied to the originating job. The server derives identity and scope from that job. Director checks the original delegation and current policy before acting. A worker cannot supply a more privileged identity, forward arbitrary shell commands for execution or approve its own escalation.

For example, a worker missing a database client can request that package in its own space. If authorized, Director installs it and returns the verified result. Otherwise the worker receives a specific refusal or waits for the person's decision. Deduplicate requests, stop on cancellation and bound retries so Director and the worker cannot refer the same problem back and forth.

Teach this flow through concise, capability-aware starting instructions and searchable tool descriptions. Include examples for installs, removals and blocked work. Keep policy in the broker.

## Container-only spaces

**Recommend one rootless Linux container per regular space.** Remove the VM choice, per-space guest kernels and libkrun runtime after migration. Linux runs the containers directly. Apple silicon runs them inside one shared Linux machine per TurnPanel installation. A literal zero-VM Mac setup requires a remote Linux node. The shared machine is infrastructure with a fixed cost, so measure its download, idle memory and disk use separately.

This proposal treats Computer, local spaces and the current Director as explicit host features outside the regular space runtime. If every job must be containerized, move Director into a container and retire local job execution as a separate change. Access to the user's actual desktop would then require a separately authorized host helper.

### Open-source Mac options

| Option | Fit | Tradeoff |
| --- | --- | --- |
| [Lima with VZ](https://lima-vm.io/docs/config/vmtype/vz/) and the existing Linux sandbox | **First prototype.** Run the same Go helper inside a dedicated Linux machine. Use [virtiofs](https://lima-vm.io/docs/config/mount/) for explicitly granted folders. | Retains existing policy and guest protocol if the helper works unchanged. TurnPanel must manage machine updates, lifecycle and the host-to-Linux connection. |
| [Colima](https://github.com/abiosoft/colima) with containerd or Docker | Fastest experiment with a conventional container engine and OCI images. Use a dedicated profile. | Adds engine lifecycle and requires translating TurnPanel's network, user and mount rules. Avoid exposing the engine socket to jobs. |
| [Podman Machine](https://docs.podman.io/en/latest/markdown/podman-machine.1.html) on Mac and native Podman on Linux | Best alternative if replacing the custom launcher with a common open-source engine on both platforms is a goal. | Requires a new mapping for networking, ownership, limits and persistent storage. Test before committing to an engine switch. |
| [Apple Containerization](https://github.com/apple/containerization) | Native Swift integration on Apple silicon. | Each container has its own lightweight VM. Exclude for the shared-kernel design. |

The native development profile keeps the server, model runtime and UI on macOS. The Linux node uses the existing authenticated cluster link and home-node broker for execution. A standalone Linux profile remains available for testing. Disable default home shares and automatic port exposure. Keep writable container data on Linux storage. Test the existing guest socket, egress restrictions, approved mounts, subordinate IDs, TAP networking, cgroup limits and recovery after sleep. Loss of the shared machine affects all its spaces. Reconnect jobs through existing recovery paths and never rerun side effects blindly.

Compare one, five and twenty active spaces against the current runtime on the same Mac. Record cold setup, warm start, resident memory, disk growth, file throughput and failure recovery. Reject a candidate if it needs privileged jobs, broad host sharing or weaker network controls. Shared kernels also change the isolation boundary between spaces. Use separate nodes for workloads requiring separate kernels.

### Slim image and optional software

Start with the [actual package list](../../images/base/packages.txt) and [build script](../../images/base/guest/build-inside.sh). Keep Alpine initially. Changing distributions at the same time would complicate package compatibility and existing environment files.

| Installation | Contents and behavior |
| --- | --- |
| Default | Guest agent, CLI, pi, Node, shell, Git, required certificates, networking and harness compatibility libraries. No graphical processes, browser downloads or display warm-up. |
| Desktop, optional | Virtual display, fonts, capture and input, session services and a window manager. Start on demand and stop after idle. Compare Xvfb with Openbox for single-app tasks against Xfce for file management and multi-window workflows. |
| Browser, optional | Chromium, trust setup and required libraries. Install without a full desktop for headless test rendering. Interactive launches request a display if absent. Installing a desktop alone never installs a browser. |
| Development tools, optional second pass | Measure Python, pip, uv and GitHub CLI separately. Move only tools that can be restored on demand without breaking default jobs or offline use. |

Move video encoders, GStreamer and browser trust tools with the features that use them. Drop the VM-only Venus build. Audit ext4 tooling before removal because old backups may still need it. Replace ext4 creation and unpacking for new releases with a versioned root filesystem archive or OCI layers. Keep a shared read-only base and per-space writable state. Compare a simple archive for the existing helper with OCI layers if adopting an engine.

Use the same package lifecycle for these optional sets. Resolve dependencies once, cache verified downloads per node, support preloaded offline bundles and respect network settings. Preserve profiles by default on uninstall. Check running sessions and shared dependencies before removal. Test all four desktop/browser combinations on arm64 and amd64. Measure compressed transfer, installed bytes, incremental bytes per space and time to first usable task. The [historical image figures](../specs/base-image.md) compare raw filesystem sizes and compressed downloads. Rebuild matched variants before promising savings.

### Replacing browser automation

Extend the existing browser viewer in place to support desktop sessions and use a single interactive automation interface. Launch a browser there like any other application. Keep ordinary search and [web.fetch](../specs/web.md) available without any graphical packages. Update JavaScript-page guidance to request a desktop browser. Remove automatic host browser downloads and startup warm-up.

- **Desktop only for interactive work.** Retire the public [browser tools](../../packages/api/src/tools/browser.ts) after migration. Simpler discovery and one takeover experience. Pixel interaction can cost more model calls and loses structured DOM and request inspection.
- **Optional technical fallback.** Keep a private browser adapter only if measured tasks require structured access. Compare identical navigation, form, upload, download and recovery tasks before taking on this maintenance cost.
- **App testing is a separate decision.** [apps.test](../specs/apps.md) currently renders in host Chromium. Prefer an optional isolated test renderer with a scratch profile. Without it, run build and source checks and explicitly mark visual checks as skipped. Removing all browser drivers also requires replacing scripted test steps and console capture or documenting that loss.

Inventory browser calls in saved jobs, skills, apps and automations. Offer migration reports for flows without a safe equivalent. Preserve private profile boundaries and enforce one controller per desktop. A desktop can see every window on its display, so separate concurrent jobs by session or serialize them. Test cancellation, person takeover, downloads, stale windows and cross-job isolation before removing the old interface.

### Cutover and rollback

1. Prove a headless Linux space can run jobs without Chromium. Add optional desktop and browser installs independently of the Mac prototype.
2. Verify Linux and Mac container behavior against the [runtime contract](../specs/space-runtime.md). Record gaps for GPU workloads, hard disk quotas, node moves and harness sandbox modes. Do not silently relax permissions. Reconcile the runtime spec's obsolete backup note with the [backup contract](../specs/backups.md) and test full restore including member-owned files.
3. Stop creating VM spaces once the replacement passes. Inventory existing VM spaces and snapshots. The current [migration tool](../specs/space-migration.md) creates a new identity and copies selected content. Require a verified conversion preserving history, references, permissions and data, or an explicit report of losses before opting in. Keep original disks and a rollback release until acceptance. Prevent simultaneous writers and reconcile any post-cutover writes before rollback.
4. Remove per-space VM code, build artifacts and VM-specific controls after conversion and legacy backup import are tested. Retire interactive browser automation separately when the research engine passes the desktop tests. Neither removal should block shipping the smaller image.

## Full desktop automation

Integrate the existing research engine when it is supplied. Its language, protocol, supported operating systems and ability to pause or cancel mid-task remain unverified. The following describes what TurnPanel needs from the integration. Defer the binding and packaging decisions until the source is available.

### Choosing the right interface

| Task | Preferred interface |
| --- | --- |
| Install a TurnPanel app, configure a service or start a job | Registry operation with a verifiable result |
| Interact with a web page or inspect its document | Launch an optional browser in the desktop for interactive work. Use direct fetching for static content. |
| Operate a native editor, file chooser, canvas, legacy client or a workflow spanning windows | Desktop automation in an explicitly selected session |
| Complete a login, verification challenge or other person-only step | Pause for human takeover and resume after checking state |

A full desktop can reach applications that lack an API and workflows that cross browser and OS boundaries. Some sites may still reject automation. Respect site restrictions, stop at access challenges and preserve completed work for manual continuation. A block never authorizes switching to a personal profile or another machine.

### Integration boundary

- Keep TurnPanel responsible for jobs, identity, permissions, approvals, audit, progress and cancellation. Let the research engine own perception, application interaction and its existing action loop. If it runs end to end, pass a bounded task and consume progress. Avoid competing action loops.
- Probe whether the engine can enumerate windows, observe the screen, focus controls, type, click, scroll, drag, use shortcuts, wait for a state change and verify results. Expose only supported operations. Require a reliable stop mechanism and a way to pause before sensitive effects for unattended use.
- Start with a dedicated test desktop on a supported platform. The current VM browser uses Xvfb and shares a browser profile within the space. Desktop input can reach other jobs' tabs, so keep the pilot display separate. A headless host browser does not establish access to a logged-in desktop.
- Separate isolated desktops from a person's live Mac or Linux desktop. Require explicit, time-limited opt-in for the latter, show the target, provide immediate local stop and manual takeover, and release control on disconnect, lock, revoked access or job cancellation. Deny concurrent controllers. If window confinement cannot be enforced, disclose whole-session access and require an isolated session for restricted jobs.
- Treat screen content as untrusted input. Pause capture and input for private entry. Keep raw frames, typed secrets and clipboard contents out of routine logs. Route any external inference through configuration and respect offline mode. Disable unsupported external dependencies in air-gapped deployments.
- Before resuming, confirm the same session, target window and expected state. If an action may already have completed, inspect its result before repeating it. Record verified outcomes through existing job events.

**Pilot acceptance test:** Open a fictional project in a native editor, import an asset through the file picker, export a preview, and verify the output independently. Repeat with a focus change, human takeover, engine crash and cancellation. Require zero unintended input after loss of control and no duplicate export after recovery. Run the same contract tests on Apple-silicon macOS and Linux wherever the engine supports them.

## Technology choices

| Area | Recommendation | When to reconsider |
| --- | --- | --- |
| TypeScript, Node, Hono and Zod | Keep the existing API and server. Move deterministic sequences out of prompts and screens into domain services. | Profile event-loop delay, queue time and CPU during concurrent provisioning. Isolate a measured hot path before replacing a runtime. |
| Go guest agent and Linux containers | Retire per-space libkrun VMs. Prototype Lima on Mac and reuse the Linux sandbox. | Benchmark boot time, disk usage and guest overhead separately from download time. |
| SQLite, job events and existing streams | Reuse persistent jobs, approvals and recovery. Keep high-volume desktop frames out of the event store. | Measure write contention, replay latency and recovery failures under realistic load. |
| React and Tauri | Keep the clients. Consolidate progress, review and takeover controls around shared results. | Consider a platform-native helper only if the supplied engine needs a logged-in OS session or native permissions. |
| Desktop engine | Preserve its implementation language. Prefer a supervised local process with versioned IPC if compatible with the engine. | Measure observation-to-action latency, frame bandwidth, memory, cancellation and packaging before choosing transport or native code. |

The first performance target is fewer model round trips per verified outcome. Measure that alongside time spent waiting on models, downloads, execution and people. A faster server will have little effect on a workflow dominated by repeated model decisions.

## Delivery and decision gates

Follow the [phase sequence and release gates](implementation-roadmap.md). The initial container profile is opt-in.

Use existing settings to disable new automatic behavior during rollout. Preserve manual tools and installed resources. A rollback stops new automatic changes, releases desktop control and leaves completed work inspectable.

Compare the same model and fixtures before and after each phase. Include “use Claude to review this repo,” “install Codex in three spaces,” “remove the final managed package,” “install an app that needs a new capability,” and “resume a desktop export after takeover.” Require verified outcomes or accurate blockers, no unauthorized changes and no duplicate effects. Expand rollout only when successful tasks need fewer unnecessary steps without a drop in completion rate.

## Decisions to keep separate

- **Who gets Director?** Retain today's admin and host restrictions initially. An isolated Director for members needs a separate execution and identity design before changing eligibility.
- **Which changes are implicit?** Recommend allowing explicitly requested harness installs in authorized isolated spaces. Keep broad rollouts, host changes, destructive removals and new app capabilities subject to scope and existing review rules.
- **Where can the desktop engine run?** Decide after testing the supplied project. Keep host desktop access off by default and report unsupported environments honestly.

Update the affected [specifications](../specs/README.md) alongside each implementation change.
