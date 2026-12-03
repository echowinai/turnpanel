import { ApiError } from "@turnpanel/api";
import webpush from "web-push";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";

export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** `gone` means the push service says the subscription no longer exists, so it should be deleted. */
export type PushResult = "ok" | "gone" | "failed";

/** Sends one Web Push message. A seam so tests never reach a push service. */
export interface PushSender {
  send(target: PushTarget, payload: string): Promise<PushResult>;
}

export interface Vapid {
  publicKey: string;
  privateKey: string;
}

const VAPID_SECRET = "push.vapid";

/**
 * The workspace's VAPID key pair, made the first time it is needed and kept as a workspace secret
 * with broker-only delivery (notifications.md §3). It never enters a space.
 */
export function loadOrCreateVapid(secrets: WorkspaceSecrets): Vapid {
  const stored = secrets.reveal(VAPID_SECRET);
  if (stored) return JSON.parse(stored) as Vapid;
  const keys = webpush.generateVAPIDKeys();
  const vapid: Vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey };
  secrets.put({ name: VAPID_SECRET, value: JSON.stringify(vapid), by: null });
  return vapid;
}

/**
 * `subject` is a `mailto:` or `https:` contact the push services may use to reach the operator,
 * normally the owner's email.
 */
export function createWebPushSender(vapid: Vapid, subject: string): PushSender {
  return {
    async send(target, payload) {
      try {
        await webpush.sendNotification(target, payload, {
          vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
          TTL: 24 * 3600,
          timeout: 10_000,
        });
        return "ok";
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        return status === 404 || status === 410 ? "gone" : "failed";
      }
    },
  };
}

// The push services the browsers use. A subscription's endpoint is a URL the browser chose, and
// this server will POST to it, so anything else would let a signed-in person aim the server at an
// address of their choosing.
const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9.-]+\.push\.services\.mozilla\.com$/,
  /^[a-z0-9.-]*push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

export function checkPushEndpoint(endpoint: string, extraHosts: readonly string[] = []): void {
  let host: string;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:") throw new Error("not https");
    host = url.hostname.toLowerCase();
  } catch {
    throw new ApiError("invalid_input", "The push endpoint must be an https address from the browser.");
  }
  if (PUSH_HOSTS.some((re) => re.test(host)) || extraHosts.includes(host)) return;
  throw new ApiError(
    "invalid_input",
    `${host} isn't a push service TurnPanel knows. Browsers use Google, Mozilla, Apple or Microsoft push services.`,
  );
}
