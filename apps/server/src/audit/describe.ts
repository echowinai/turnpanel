import type { AuditEvent } from "@turnpanel/api";

/** Turns an id into a display name (a person, space, job or node); undefined when it isn't known. */
export type ResolveName = (id: string) => string | undefined;

function detail(event: AuditEvent, key: string): string | undefined {
  const v = event.details?.[key];
  return typeof v === "string" || typeof v === "number" ? String(v) : undefined;
}

function who(event: AuditEvent, resolve: ResolveName): string {
  const a = event.actor;
  const person = a.person ? (resolve(a.person) ?? "Someone") : undefined;
  switch (a.type) {
    case "person":
      return resolve(a.id) ?? "Someone";
    case "key":
      return `${person ?? "Someone"} (through an API key)`;
    case "job":
      return `A job of ${person ?? "someone"}`;
    case "run":
      return `A program run by ${person ?? "someone"}`;
    case "app":
      return `The app ${resolve(a.id) ?? a.id}`;
    case "node":
      return `The node ${resolve(a.id) ?? "a node"}`;
    default:
      return "TurnPanel";
  }
}

const HARNESS_LABELS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", pi: "Pi" };

const ACRONYMS = new Set(["api", "ip", "vm", "ssh", "ocsf", "csv", "dns", "tls"]);

// "space.member_added" with no template reads as "space member added", which is still plain.
function humanise(action: string): string {
  return action
    .replace(/[._]/g, " ")
    .split(" ")
    .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w))
    .join(" ");
}

/**
 * The sentence the Activity views show for an event (audit.md §9), such as "Priya started a job
 * with Claude Code". Uses only fields that are safe to show (never secret values or content).
 * `resolveName` maps person, space and job ids to names; unknown ids fall back to the target's
 * own name or a generic word.
 */
export function describeEvent(event: AuditEvent, resolveName: ResolveName): string {
  const subject = who(event, resolveName);
  const t = event.target;
  const name = t?.name ?? (t?.id ? resolveName(t.id) : undefined);
  const quoted = name ? `"${name}"` : undefined;
  const space = quoted ?? "the space";
  const rawHarness = detail(event, "harness");
  const harness = rawHarness ? (HARNESS_LABELS[rawHarness] ?? rawHarness) : undefined;

  const phrase = ((): string => {
    switch (event.action) {
      case "session.sign_in":
        return "signed in";
      case "session.sign_in_failed":
        return "had a failed sign-in";
      case "session.sign_out":
        return "signed out";
      case "session.revoked":
        return "ended a session";
      case "password.changed":
        return "changed a password";
      case "passkey.added":
        return "added a passkey";
      case "person.invited":
        return "invited someone";
      case "person.invitation_revoked":
        return `cancelled the invitation to ${name ?? "someone"}`;
      case "person.profile_changed":
        return "changed their profile";
      case "person.joined":
        return "joined the organization";
      case "person.role_changed":
        return `changed ${name ?? "someone"}'s role${detail(event, "role") ? ` to ${detail(event, "role")}` : ""}`;
      case "person.removed":
        return `removed ${name ?? "someone"} from the organization`;
      case "key.created":
        return `created the API key ${quoted ?? ""}`.trim();
      case "key.revoked":
        return `revoked the API key ${quoted ?? ""}`.trim();
      case "key.used":
        return "used an API key";
      case "space.created":
        return `created the space ${quoted ?? ""}`.trim();
      case "space.updated":
        return `changed the settings of ${space}`;
      case "space.archived":
        return `${event.details?.restore === true ? "restored" : "archived"} ${space}`;
      case "space.deleted":
        return `deleted ${space}`;
      case "space.member_added":
        return `added ${name ?? "someone"} to the space`;
      case "space.member_removed":
        return `removed ${name ?? "someone"} from the space`;
      case "space.restarted":
        return "restarted the space";
      case "space.stopped":
        return "stopped the space";
      case "space.started":
        return "started the space";
      case "space.resources_changed":
        return "changed the space's resources";
      case "space.folder_shared":
        return `shared the folder ${quoted ?? ""}`.trim();
      case "space.folder_unshared":
        return `stopped sharing the folder ${quoted ?? ""}`.trim();
      case "space.network_policy_changed":
        return `set the network policy to ${detail(event, "mode") ?? "a new one"}`;
      case "space.env_changed":
        return "changed the space's environment";
      case "onboarding.step": {
        const status = detail(event, "status");
        const step = detail(event, "step") ?? "a page";
        return status === "skipped"
          ? `skipped the setup page ${step}`
          : status === "reopened"
            ? `opened the setup page ${step} again`
            : `finished the setup page ${step}`;
      }
      case "job.started":
        return `started a job${harness ? ` with ${harness}` : ""}`;
      case "job.message_sent":
        return "sent a message to a job";
      case "job.stopped":
        return "stopped a job";
      case "job.task_stopped":
        return "stopped a job's background task";
      case "job.message_edited":
        return "edited a message in a job and ran it again";
      case "job.turn_retried":
        return "ran a job's turn again";
      case "job.message_deleted":
        return "deleted a message from a job";
      case "job.forked":
        return "forked a job";
      case "job.taken_over":
        return `took over ${quoted ? `the job ${quoted}` : "a job"}`;
      case "job.feedback_given":
        return "rated a message in a job";
      case "job.archived":
        return "archived a job";
      case "job.deleted":
        return "deleted a job";
      case "job.harness_permission_changed":
        return t?.type === "job" ? "changed a job's permission mode" : "changed a harness permission mode";
      case "approval.requested":
        return "asked for approval";
      case "approval.resolved":
        return "answered an approval";
      case "access.denied":
        return `was refused ${t?.name ?? "an action"}`;
      case "file.written":
        return `saved the file ${quoted ?? ""}`.trim();
      case "file.deleted":
        return `deleted the file ${quoted ?? ""}`.trim();
      case "file.copied":
        return `copied the file ${quoted ?? ""}`.trim();
      case "file.moved":
        return `moved the file ${quoted ?? ""}`.trim();
      case "folder.created":
        return `created the folder ${quoted ?? ""}`.trim();
      case "file.downloaded":
        return `downloaded the file ${quoted ?? ""}`.trim();
      case "memory.saved":
        return `saved the memory ${quoted ?? ""}`.trim();
      case "memory.forgotten":
        return `forgot the memory ${quoted ?? ""}`.trim();
      case "skill.edited":
        return `edited the skill ${quoted ?? ""}`.trim();
      case "harness_sync.ran": {
        const counts = (["imported", "skipped", "flagged"] as const)
          .map((k) => `${detail(event, k) ?? "0"} ${k}`)
          .join(", ");
        return `synced skills and memory from harnesses (${counts})`;
      }
      case "secret.created":
        return `added the secret ${quoted ?? ""}`.trim();
      case "secret.replaced":
        return `replaced the secret ${quoted ?? ""}`.trim();
      case "secret.deleted":
        return `deleted the secret ${quoted ?? ""}`.trim();
      case "secret.delivered":
        return `received the secret ${quoted ?? ""}${detail(event, "mode") ? ` (${detail(event, "mode")})` : ""}`.trim();
      case "secret.placeholder_blocked":
        return `tried to send the placeholder for ${quoted ?? "a secret"} to a host it isn't bound to`;
      case "automation.created":
        return `created the automation ${quoted ?? ""}`.trim();
      case "automation.changed":
        return `changed the automation ${quoted ?? ""}`.trim();
      case "automation.enabled":
        return `turned on the automation ${quoted ?? ""}`.trim();
      case "automation.disabled":
        return `turned off the automation ${quoted ?? ""}`.trim();
      case "automation.run_started":
        return `ran the automation ${quoted ?? ""}`.trim();
      case "automation.run_finished":
        return `finished running ${quoted ? `the automation ${quoted}` : "an automation"}${detail(event, "status") ? ` (${detail(event, "status")})` : ""}`;
      case "app.installed":
        return `installed the app ${quoted ?? ""}`.trim();
      case "app.uninstalled":
        return `removed the app ${quoted ?? ""}`.trim();
      case "integration.connected":
        return `connected ${quoted ?? "an integration"}`;
      case "integration.disconnected":
        return `disconnected ${quoted ?? "an integration"}`;
      case "browser.started":
        return "started a browser";
      case "browser.handoff_requested":
        return "asked a person to take over the browser";
      case "model.downloaded":
        return `downloaded the model ${quoted ?? ""}`.trim();
      case "model.unloaded":
        return `ejected the model ${quoted ?? ""} from memory`.replace("  ", " ");
      case "egress.connection":
        return `connected to ${detail(event, "host") ?? "a host"}`;
      case "preview.opened":
        return "opened a preview";
      case "port.forwarded":
        return `forwarded port ${detail(event, "port") ?? ""} to their computer`.replace("  ", " ");
      case "port.forward_stopped":
        return `stopped forwarding port ${detail(event, "port") ?? ""}`.trim();
      case "port.lan_shared":
        return `shared port ${detail(event, "port") ?? ""} on their local network`.replace("  ", " ");
      case "port.lan_unshared":
        return `stopped sharing port ${detail(event, "port") ?? ""} on their local network`.replace(
          "  ",
          " ",
        );
      case "audit.queried":
        return "searched the audit log";
      case "audit.exported":
        return "exported the audit log";
      case "push.subscribed":
        return "turned on push notifications on a device";
      case "push.unsubscribed":
        return "turned off push notifications on a device";
      case "tool.called":
        return `used ${t?.name ?? "a tool"}`;
      default:
        return humanise(event.action);
    }
  })();

  const suffix = event.outcome === "denied" ? " (refused)" : event.outcome === "failure" ? " (failed)" : "";
  // "was refused ..." already says so.
  return `${subject} ${phrase}${event.action === "access.denied" ? "" : suffix}`;
}
