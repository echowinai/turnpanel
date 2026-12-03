import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

let owner: OwnerServer;
let memberCookie = "";
beforeAll(async () => {
  owner = await startOwnerServer();
  const invite = await owner.tool<{ link: string }>("people.invite", {
    email: "priya@example.org",
    role: "member",
  });
  const accepted = await fetch(`${owner.server.url}/api/v1/invitations/accept`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: owner.server.url },
    body: JSON.stringify({
      token: invite.body.link.split("/invite/")[1],
      name: "Priya Shah",
      password: "marble-harbour-47-sunrise",
    }),
  });
  memberCookie = (accepted.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}, 60_000);
afterAll(async () => {
  await owner?.server.stop();
});

async function subscribe(cookie: string) {
  const socket = new WebSocket(`${owner.server.url.replace("http", "ws")}/api/v1/stream`, {
    headers: { cookie, origin: owner.server.url },
  });
  const events: { event?: { titleBarColour?: string }; op: string }[] = [];
  socket.on("message", (data) => events.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ op: "sub", id: "appearance", topic: "workspace:appearance" }));
  await waitFor(() => events.length > 0);
  return { socket, events };
}

describe("organization title bar", () => {
  it("refuses member writes and unknown presets through the real broker and contract", async () => {
    const res = await fetch(`${owner.server.url}/api/v1/tools/settings.set`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: memberCookie, origin: owner.server.url },
      body: JSON.stringify({ titleBarColour: "ocean" }),
    });
    expect(res.status).toBe(403);
    expect((await owner.tool("settings.set", { titleBarColour: "unknown" })).status).toBe(400);
  });
  it("sends the initial choice, saves live for two members, and snapshots changes missed while offline", async () => {
    const a = await subscribe(owner.cookie());
    const b = await subscribe(memberCookie);
    try {
      expect(a.events[0]?.event).toEqual({ titleBarColour: "default" });
      expect(b.events[0]?.event).toEqual({ titleBarColour: "default" });
      expect((await owner.tool("settings.set", { titleBarColour: "ocean" })).status).toBe(200);
      await waitFor(
        () =>
          a.events.at(-1)?.event?.titleBarColour === "ocean" &&
          b.events.at(-1)?.event?.titleBarColour === "ocean",
      );
      const methods = (await (await fetch(`${owner.server.url}/api/sign-in/methods`)).json()) as {
        titleBarColour: string;
      };
      expect(methods.titleBarColour).toBe("ocean");
      b.socket.close();
      await owner.tool("settings.set", { titleBarColour: "default" });
      await waitFor(() => a.events.at(-1)?.event?.titleBarColour === "default");
      const reconnected = await subscribe(memberCookie);
      expect(reconnected.events[0]?.event?.titleBarColour).toBe("default");
      reconnected.socket.close();
    } finally {
      a.socket.close();
      b.socket.close();
    }
  });
});
