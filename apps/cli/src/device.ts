import { ApiError } from "@turnpanel/api";
import type { ApiClient } from "./client.js";
import type { Ctx } from "./context.js";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/**
 * The device flow (identity.md): shows a code and a link, waits for the person to approve it in the browser and
 * returns the access token. `purpose` finishes "To ..., open:" and `retry` is the command to run again.
 */
export async function deviceSignIn(
  ctx: Ctx,
  client: ApiClient,
  clientId: string,
  purpose: string,
  retry: string,
): Promise<string> {
  const started = await client.request("POST", "/api/auth/device/code", { client_id: clientId });
  const code = asRecord(started) as unknown as DeviceCode;
  if (!code.device_code || !code.user_code) {
    throw new ApiError(
      "internal",
      "The server's sign-in answer wasn't what the CLI expected. Update the CLI and try again.",
    );
  }
  const link = code.verification_uri_complete ?? code.verification_uri;
  ctx.deps.stderr(
    `To ${purpose}, open:\n  ${link}\nand check that the code is:\n  ${code.user_code}\nWaiting for you to approve it...\n`,
  );

  let intervalSeconds = code.interval ?? 5;
  const deadline = Date.now() + code.expires_in * 1000;
  while (Date.now() < deadline) {
    await ctx.deps.sleep(intervalSeconds * 1000);
    const res = await client.requestRaw("POST", "/api/auth/device/token", {
      grant_type: DEVICE_GRANT,
      device_code: code.device_code,
      client_id: clientId,
    });
    const body = asRecord(res.body);
    if (res.ok && typeof body.access_token === "string") return body.access_token;
    switch (body.error) {
      case "authorization_pending":
        break;
      case "slow_down":
        intervalSeconds += 5;
        break;
      case "access_denied":
        throw new ApiError(
          "forbidden",
          `The sign-in was declined in the browser. Run \`${retry}\` to try again.`,
        );
      case "expired_token":
        throw new ApiError("unauthenticated", `The code ran out of time. Run \`${retry}\` again.`);
      default:
        throw new ApiError(
          res.status >= 500 ? "unavailable" : "internal",
          `The server could not finish sign-in (${res.status}). Try again in a moment.`,
        );
    }
  }
  throw new ApiError("unauthenticated", `The code ran out of time. Run \`${retry}\` again.`);
}
