import { describe, expect, it } from "vitest";
import { connect } from "./client.js";
import { createClient, TurnpanelError } from "./index.js";
import { type AppContext, type AppToHost, type HostToApp, parseAppMessage } from "./protocol.js";

const context: AppContext = {
  appId: "app_01jtestaaaaaaaaaaaaaaaaaaa",
  theme: "light",
  mount: "page",
  viewId: null,
  props: {},
  person: { displayName: "Sam Rivera" },
  sdkVersion: "1",
};

const env = {
  document: { documentElement: {} as HTMLElement },
  getComputedStyle: () =>
    ({
      getPropertyValue: (n: string) => (n === "--tp-color-ink" ? " oklch(23% 0 0) " : ""),
    }) as unknown as CSSStyleDeclaration,
};

/** A fake host on the other end of the channel: answers each request with `answer`. */
function setup(answer: (m: AppToHost) => HostToApp | undefined) {
  const { port1, port2 } = new MessageChannel();
  const seen: AppToHost[] = [];
  port2.onmessage = (e: MessageEvent<AppToHost>) => {
    seen.push(e.data);
    const reply = answer(e.data);
    if (reply) port2.postMessage(reply);
  };
  const client = createClient(port1, context, env);
  const done = () => {
    port1.close();
    port2.close();
  };
  return { client, seen, host: port2, done };
}

const ok = (m: AppToHost, value: unknown): HostToApp | undefined =>
  "id" in m ? { type: "response", id: m.id, ok: true, value } : undefined;

describe("the client", () => {
  it("sends a tool call over the port and resolves with the host's answer", async () => {
    const t = setup((m) => ok(m, { items: [] }));
    const result = await t.client.call("memory.search", { query: "tea", limit: 8 });
    expect(result).toEqual({ items: [] });
    expect(t.seen[0]).toMatchObject({ type: "call", tool: "memory.search", args: { query: "tea" } });
    t.done();
  });

  it("asks for the viewer's own profile, and passes on a null image as it is", async () => {
    const t = setup((m) => ok(m, { id: "usr_sam", name: "Sam Rivera", image: null }));
    expect(await t.client.profile()).toEqual({ id: "usr_sam", name: "Sam Rivera", image: null });
    expect(t.seen[0]).toMatchObject({ type: "call", tool: "people.myProfile", args: {} });
    t.done();
  });

  it("asks for everyone in the space and gives the list itself", async () => {
    const people = [
      { id: "usr_sam", name: "Sam Rivera", image: null },
      { id: "usr_priya", name: "Priya Shah", image: "data:image/png;base64,AAAA" },
    ];
    const t = setup((m) => ok(m, { items: people }));
    expect(await t.client.people()).toEqual(people);
    expect(t.seen[0]).toMatchObject({ type: "call", tool: "people.inSpace", args: {} });
    t.done();
  });

  it("refuses to send a tool that apps can't call at all", async () => {
    const t = setup((m) => ok(m, null));
    await expect(t.client.call("people.me" as never, {} as never)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(t.seen).toHaveLength(0);
    t.done();
  });

  it("rejects with the host's error code and message", async () => {
    const t = setup((m) =>
      "id" in m
        ? {
            type: "response",
            id: m.id,
            ok: false,
            error: { code: "forbidden", message: "This app didn't declare web.fetch." },
          }
        : undefined,
    );
    const error = await t.client
      .call("web.fetch", { url: "https://example.org" } as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TurnpanelError);
    expect(error).toMatchObject({ code: "forbidden" });
    t.done();
  });

  it("maps storage and db helpers onto tool calls", async () => {
    const t = setup((m) => {
      if (m.type !== "call") return undefined;
      if (m.tool === "storage.get") return ok(m, { found: true, value: { n: 1 }, version: 3 });
      if (m.tool === "db.query") return ok(m, { columns: ["a"], rows: [{ a: 1 }], truncated: false });
      if (m.tool === "storage.set") return ok(m, { version: 4 });
      return ok(m, null);
    });
    expect(await t.client.storage.get("prefs", { scope: "person" })).toEqual({ n: 1 });
    await t.client.storage.set("prefs", { n: 2 });
    expect(await t.client.db.query("select 1 as a")).toEqual([{ a: 1 }]);
    expect(
      t.seen.map((m) =>
        m.type === "call" ? `${m.tool}:${JSON.stringify((m.args as { scope?: string }).scope)}` : m.type,
      ),
    ).toEqual(['storage.get:"person"', 'storage.set:"app"', "db.query:undefined"]);
    t.done();
  });

  it("delivers subscribed events and context changes", async () => {
    const t = setup(() => undefined);
    const got: unknown[] = [];
    const off = t.client.subscribe("db.changed", (d) => got.push(d));
    const contexts: string[] = [];
    t.client.onContext((c) => contexts.push(c.theme));
    t.host.postMessage({
      type: "event",
      topic: "db.changed",
      data: { tables: ["notes"] },
    } satisfies HostToApp);
    t.host.postMessage({ type: "context", context: { ...context, theme: "dark" } } satisfies HostToApp);
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([{ tables: ["notes"] }]);
    expect(contexts).toEqual(["dark"]);
    expect(t.client.context.theme).toBe("dark");
    off();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.seen.map((m) => m.type)).toEqual(["subscribe", "unsubscribe"]);
    t.done();
  });

  it("asks the host about and opens a job the app started, resolving with the host's answer", async () => {
    const t = setup((m) =>
      m.type === "host"
        ? ok(m, {
            jobId: "job_one",
            state: m.method === "job.open" ? "available" : "archived",
            title: "Summary",
          })
        : undefined,
    );
    expect(await t.client.job.check("job_one")).toEqual({
      jobId: "job_one",
      state: "archived",
      title: "Summary",
    });
    expect(await t.client.job.open("job_one")).toMatchObject({ state: "available" });
    expect(t.seen).toMatchObject([
      { type: "host", method: "job.check", args: { jobId: "job_one" } },
      { type: "host", method: "job.open", args: { jobId: "job_one" } },
    ]);
    t.done();
  });

  it("asks the host to open https and http links and refuses other schemes itself", async () => {
    const t = setup((m) => ok(m, null));
    await t.client.link.open("https://docs.example.org/guide");
    await expect(t.client.link.open("javascript:alert(1)")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(t.client.link.open("file:///etc/passwd")).rejects.toMatchObject({ code: "invalid_input" });
    expect(t.seen).toEqual([
      {
        type: "host",
        id: expect.any(Number),
        method: "link.open",
        args: { url: "https://docs.example.org/guide" },
      },
    ]);
    t.done();
  });

  it("reads design tokens from the page", () => {
    const t = setup(() => undefined);
    expect(t.client.ui.token("color-ink")).toBe("oklch(23% 0 0)");
    t.done();
  });

  it("says in its hello that it reports its first render, and reports it on the channel", async () => {
    const posted: unknown[] = [];
    const listeners: ((e: MessageEvent) => void)[] = [];
    const page = {
      ...env,
      parent: { postMessage: (m: unknown) => posted.push(m) },
      addEventListener: (_: "message", l: (e: MessageEvent) => void) => listeners.push(l),
      removeEventListener: () => {},
    };
    const connecting = connect(page, 1_000);
    expect(posted[0]).toEqual({ type: "tp:hello", version: 1, ready: true });
    const { port1, port2 } = new MessageChannel();
    const seen: AppToHost[] = [];
    port2.onmessage = (e: MessageEvent<AppToHost>) => seen.push(e.data);
    for (const l of listeners)
      l(new MessageEvent("message", { data: { type: "tp:init", version: 1, context }, ports: [port1] }));
    const client = await connecting;
    client.ui.ready();
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([{ type: "ready" }]);
    port1.close();
    port2.close();
  });
});

describe("the protocol", () => {
  it("accepts well-formed app messages and drops everything else", () => {
    expect(parseAppMessage({ type: "call", id: 1, tool: "db.query", args: {} })).toBeDefined();
    expect(parseAppMessage({ type: "call", id: "1", tool: "db.query" })).toBeUndefined();
    expect(parseAppMessage({ type: "host", id: 1, method: "eval", args: {} })).toBeUndefined();
    expect(parseAppMessage({ type: "host", id: 1, method: "job.open", args: { jobId: "j" } })).toBeDefined();
    expect(parseAppMessage({ type: "subscribe", topic: "x".repeat(500) })).toBeUndefined();
    expect(parseAppMessage(null)).toBeUndefined();
    expect(parseAppMessage({ type: "resize", height: 1e9 })).toEqual({ type: "resize", height: 100_000 });
  });
});

describe("SDK file and blob uploads", () => {
  it("uses files.write sessions for blobs and reports each acknowledged chunk", async () => {
    let offset = 0;
    const actions: string[] = [];
    const t = setup((m) => {
      if (m.type !== "call" || m.tool !== "files.write") return ok(m, {});
      const args = m.args as { content?: string; upload?: { action: string } };
      const action = args.upload?.action ?? "inline";
      actions.push(action);
      if (action === "chunk") offset += atob(args.content ?? "").length;
      return ok(m, { path: "/space/data.bin", size: 700_000, offset });
    });
    try {
      const progress: number[] = [];
      await t.client.upload("/space/data.bin", new Blob([new Uint8Array(700_000)]), {
        onProgress: (p) => progress.push(p.percent),
      });
      expect(actions).toEqual(["status", "chunk", "chunk", "finish"]);
      expect(offset).toBe(700_000);
      expect(progress.at(-1)).toBe(100);
    } finally {
      t.done();
    }
  });
});
