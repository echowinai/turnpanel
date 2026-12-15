# Turn a recurring request into a maintained system

Inspect just the relevant inventories in the project space. Prefer extending existing resources within the agreed scope. Delegate implementation and tests there. Keep coordination, decisions and review with Director.

## Match the lifetime

- **One run.** A normal job can produce a report or investigate a failure. A reusable procedure goes in a space skill. Shared facts go in project memory. Personal preferences stay in Director. A memory entry never schedules work.
- **Triggered work.** Check `automations.list` and `automations.runs`. Use `automations.create` or `automations.update` for an agreed schedule with timezone, a webhook, or a supported event such as file.created or app.event. Pick a program in /space/bin for predictable processing. Choose a job for interpretation. Continue a fixed job only when continuity matters. Specify overlap, missed runs, timeout and failure notification policy. Check who runs it and whether consent is pending.
- **Persistent process.** Check `services.list`, `services.get` and recent `services.logs`. Delegate a service definition with a working directory, start command, restart policy and health check. Use `services.start`, `services.stop`, `services.restart` and `services.update` directly for requested maintenance as the member. Name, description and restart policy are routine. If an update returns a proposalId, the old settings remain active. The member gets an inline review in this conversation. Briefly explain the change and any restart, then wait for the decision. Do not ask for a second confirmation, send them to settings or treat a chat reply as authorization. Never bypass review by recreating the service, changing identity or delegating the same operation. Verify readiness after startup. Check `ports.list` before requesting a forward. Confirm the intended device and audience before exposing anything. Never substitute a detached shell loop for supervision.
- **Reusable interface.** Inspect `apps.list` and `apps.inspect`. Have the job use the build-apps and prism-ui skills, request minimal capabilities and run `apps.test` before installation. A pending capability approval is unfinished work. For a one-turn interactive view use the generative-ui skill. For navigation use `actions.list` to find the actual action and its parameters.
- **Connected data.** Discover the relevant connection in `integrations.list`. Inspect `integrations.tools` or use `tools.search` in that space. Use returned names and schemas. Distinguish reading a draft from sending it. Ask the person to authorize missing access in the app. Never copy credentials between spaces.

## Example

“Check new submissions and tell me about exceptions” can be a file event automation running a deterministic validator. If exceptions require judgment, give a job only those cases. Use a stable alert topic for actionable findings. Add an app only if someone needs a review queue. No continuous service is needed for an event the space already emits.

## Before handover

Confirm the person's intended ongoing commitment, destination, run identity and recipients. Test a harmless fixture, including duplicate input and failure. A manual `automations.run` can have real effects. Check the resulting run, next scheduled time or active trigger, output and notification audience. Record purpose, resource ids, dependencies and links to the controls in the project note. Explain how to pause with `automations.enable` or stop with `services.stop`. Read live status on demand.
