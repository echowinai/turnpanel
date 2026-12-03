import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const worker = readFileSync(join(process.cwd(), "apps/ui/public/sw.js"), "utf8");

describe("service worker source", () => {
  it("carries the revision placeholder the build stamps, and keeps push handling", () => {
    expect(worker).toContain("__BUILD_REVISION__");
    expect(worker).toContain('addEventListener("push"');
    expect(worker).toContain('addEventListener("notificationclick"');
  });

  it("never caches the API, MCP or hooks", () => {
    for (const p of ["/api/", "/mcp", "/hooks/"]) expect(worker).toContain(`"${p}"`);
  });
});

describe("service worker shell cache", () => {
  /** Runs the worker with the cache on, then sends it one navigation and reports what it cached as the shell. */
  async function navigate(path: string, res: Response): Promise<string | null> {
    const listeners: Record<string, (e: unknown) => void> = {};
    let shell: string | null = null;
    const self = {
      location: { origin: "https://panel.example.org" },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners[type] = fn;
      },
    };
    const caches = {
      open: async () => ({
        put: async (key: string, r: Response) => {
          shell = `${key} <- ${await r.text()}`;
        },
      }),
    };
    new Function("self", "caches", "fetch", worker.replace('"__BUILD_REVISION__"', '"r1"'))(
      self,
      caches,
      async () => res,
    );
    let answered: Promise<Response> | undefined;
    listeners.fetch?.({
      request: { method: "GET", url: `https://panel.example.org${path}`, mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        answered = p;
      },
    });
    await answered;
    await new Promise((r) => setTimeout(r, 0));
    return shell;
  }
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });

  it("keeps the app's own page as the offline shell", async () => {
    expect(await navigate("/spaces/spc_1/jobs", html("app"))).toBe("/ <- app");
  });

  it("never lets a space's port preview or another server page replace it", async () => {
    expect(await navigate("/spaces/spc_1/ports/3000/", html("preview"))).toBeNull();
    expect(await navigate("/oauth/callback/x", html("signed in"))).toBeNull();
    expect(
      await navigate("/somewhere", new Response("{}", { headers: { "content-type": "application/json" } })),
    ).toBeNull();
  });
});
