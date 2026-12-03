import type { ApiClient } from "../api/client";

/**
 * Passkeys through the browser's own WebAuthn, talking to the server's passkey routes (identity.md section 3). The
 * server takes the relying party from the address the browser is on, so a passkey made here belongs to this address.
 */

type Json = Record<string, unknown>;

const isIpHost = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");

/** Whether this browser, on this address, can use a passkey; false names no reason, the page gives the words. */
export function passkeysHere(): boolean {
  if (typeof window === "undefined" || !window.PublicKeyCredential) return false;
  if (!window.isSecureContext) return false;
  return !isIpHost(window.location.hostname);
}

export const PASSKEY_ADDRESS_WORDS =
  "Passkeys work on this organization's own address, such as its domain or its tunnel address. Open TurnPanel there to add or use one.";

/**
 * A browser that says no is told in plain words, not as a stack. On sign-in a browser reports "cancelled" and "this
 * device has no passkey for this address" as the same error on purpose (so a site can't probe for passkeys), so the
 * words cover both and name the cause people don't guess: a passkey works only on the address it was made on.
 */
function wordsFor(err: unknown, action: "add" | "sign-in"): Error {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError")
      return new Error(
        action === "sign-in"
          ? `No passkey was used. Either the prompt was closed, or this device has no passkey for ${window.location.hostname}: a passkey works only on the address it was made on. Sign in another way, then add one here from your profile.`
          : "The passkey prompt was closed or timed out. Try again.",
      );
    if (err.name === "InvalidStateError")
      return new Error("This device already has a passkey for this organization.");
    if (err.name === "SecurityError") return new Error(PASSKEY_ADDRESS_WORDS);
  }
  return err instanceof Error ? err : new Error("The passkey didn't work. Try again.");
}

export async function addPasskey(api: ApiClient, name: string): Promise<void> {
  const options = await api.getJson<Json>(
    `/api/auth/passkey/generate-register-options?name=${encodeURIComponent(name)}`,
  );
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options as never),
    });
  } catch (err) {
    throw wordsFor(err, "add");
  }
  if (!credential) throw new Error("The passkey prompt was cancelled. Try again.");
  await api.postJson("/api/auth/passkey/verify-registration", {
    response: (credential as PublicKeyCredential).toJSON(),
    name,
  });
}

/** Signs in with a passkey; the session cookie is set by the response. */
export async function signInWithPasskey(api: ApiClient): Promise<void> {
  const options = await api.getJson<Json>("/api/auth/passkey/generate-authenticate-options");
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options as never),
    });
  } catch (err) {
    throw wordsFor(err, "sign-in");
  }
  if (!credential) throw new Error("The passkey prompt was cancelled. Try again.");
  await api.postJson("/api/auth/passkey/verify-authentication", {
    response: (credential as PublicKeyCredential).toJSON(),
  });
}

export async function removePasskey(api: ApiClient, id: string): Promise<void> {
  await api.postJson("/api/auth/passkey/delete-passkey", { id });
}
