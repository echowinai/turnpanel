import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appContentSecurityPolicy, appPageHeaders, buildApp, licenceAllowed } from "./build.js";
import { HOST_SCRIPT_HASHES } from "./host-scripts.js";
import { type AppManifest, appManifest } from "./manifest.js";

// Each test bundles an app, which runs past the default five seconds when the whole suite shares the machine.
vi.setConfig({ testTimeout: 20_000 });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tp-build-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function project(files: Record<string, string>, manifest: Partial<AppManifest> = {}): AppManifest {
  const full = appManifest.parse({
    id: "app_01jtestaaaaaaaaaaaaaaaaaaa",
    name: 'Fixture <app> & "co"',
    version: "1.0.0",
    runtime: "web",
    ...manifest,
  });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return full;
}

const MAIN = `import { useState } from "react";
import { useContext } from "@turnpanel/app-sdk/react";
import "./style.css";

export default function App() {
  const [n, setN] = useState(0);
  const { person } = useContext();
  return <main><h1>Hello {person.displayName}</h1><button onClick={() => setN(n + 1)}>Count {n}</button></main>;
}
`;

describe("buildApp", () => {
  it("bundles a React app with its CSS into one self-contained page", async () => {
    const manifest = project({ "main.jsx": MAIN, "style.css": "h1 { color: red; }" });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const { html } = out.built;
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<title>Fixture &#60;app&#62; &#38; &#34;co&#34;</title>");
    // Tokens and the base stylesheet come first, then the app's own CSS.
    expect(html.indexOf("--tp-color-ink")).toBeLessThan(html.indexOf("h1{color:red}"));
    expect(html).toContain("@layer tp-base");
    // Nothing is loaded from anywhere else.
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(out.built.bytes).toBeLessThan(5 * 1024 * 1024);
  });

  it("reports a syntax error with its file and line", async () => {
    const manifest = project({ "main.jsx": "export default function App() { return <div>; }" });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.errors.join("\n")).toMatch(/main\.jsx:1/);
  });

  it("says so when the entry is missing", async () => {
    const out = await buildApp(dir, project({}));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.errors[0]).toContain("main.jsx doesn't exist");
  });

  it("refuses to bundle files outside the app's folder", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tp-outside-"));
    writeFileSync(join(outside, "secret.txt"), "top secret");
    try {
      // An import path uses forward slashes on every platform.
      const rel = relative(dir, join(outside, "secret.txt")).split(sep).join("/");
      const manifest = project({
        "main.jsx": `import secret from ${JSON.stringify(rel)};\nexport default function App() { return <p>{secret}</p>; }`,
      });
      const out = await buildApp(dir, manifest);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.errors.join("\n")).toContain("outside the app's folder");

      // A symbolic link inside the folder that points out is the same thing.
      symlinkSync(outside, join(dir, "linked"));
      const viaLink = project({
        "main.jsx": `import secret from "./linked/secret.txt";\nexport default function App() { return <p>{secret}</p>; }`,
      });
      const out2 = await buildApp(dir, viaLink);
      expect(out2.ok).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses network imports", async () => {
    const manifest = project({
      "main.jsx": `import x from "https://example.org/x.js";\nexport default function App() { return <p>{x}</p>; }`,
    });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(false);
  });

  it("bundles an installed dependency and lists it with its licence", async () => {
    const manifest = project(
      {
        "main.jsx": `import { greet } from "tiny-greeter";\nexport default function App() { return <p>{greet("Priya")}</p>; }`,
        "node_modules/tiny-greeter/package.json": JSON.stringify({
          name: "tiny-greeter",
          version: "2.1.0",
          license: "MIT",
          main: "index.js",
        }),
        "node_modules/tiny-greeter/index.js": "exports.greet = (n) => 'Hi ' + n;",
      },
      { dependencies: { "tiny-greeter": "2.1.0" } },
    );
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(true);
    if (out.ok)
      expect(out.built.dependencies).toEqual([{ name: "tiny-greeter", version: "2.1.0", license: "MIT" }]);
  });

  it("blocks a dependency whose licence is not on the allow-list", async () => {
    const manifest = project({
      "main.jsx": `import { x } from "copyleft-lib";\nexport default function App() { return <p>{x}</p>; }`,
      "node_modules/copyleft-lib/package.json": JSON.stringify({
        name: "copyleft-lib",
        version: "1.0.0",
        license: "GPL-3.0-only",
        main: "index.js",
      }),
      "node_modules/copyleft-lib/index.js": "exports.x = 1;",
    });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.errors[0]).toContain("GPL-3.0-only");
  });

  it("uses one React for the host and the app", async () => {
    // An app-local React would give hooks two dispatchers; the alias keeps one copy.
    const manifest = project({
      "main.jsx": `import { useState } from "react";\nexport default function App() { const [a] = useState(1); return <p>{a}</p>; }`,
      "node_modules/react/package.json": JSON.stringify({
        name: "react",
        version: "0.0.1",
        license: "MIT",
        main: "index.js",
      }),
      "node_modules/react/index.js": "throw new Error('the app copy of react must not be used');",
    });
    const out = await buildApp(dir, manifest);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.built.html).not.toContain("the app copy of react must not be used");
  });
});

describe("licenceAllowed", () => {
  it("handles SPDX expressions", () => {
    expect(licenceAllowed("MIT")).toBe(true);
    expect(licenceAllowed("(MIT OR GPL-3.0-only)")).toBe(true);
    expect(licenceAllowed("MIT AND GPL-3.0-only")).toBe(false);
    expect(licenceAllowed("GPL-3.0-only")).toBe(false);
    expect(licenceAllowed("UNKNOWN")).toBe(false);
  });
});

describe("the page's headers", () => {
  it("lock the page to its own inline script and style, with no network", async () => {
    const manifest = project({ "main.jsx": MAIN, "style.css": "h1 { margin: 0 }" });
    const out = await buildApp(dir, manifest);
    if (!out.ok) throw new Error(out.errors.join());
    const csp = appContentSecurityPolicy(out.built);
    const directive = (name: string) => csp.split("; ").find((d) => d.startsWith(`${name} `));

    expect(directive("default-src")).toBe("default-src 'none'");
    expect(directive("connect-src")).toBe("connect-src 'none'");
    expect(directive("script-src")).toBe(
      `script-src ${HOST_SCRIPT_HASHES.map((h) => `'${h}'`).join(" ")} '${out.built.scriptHash}'`,
    );
    expect(csp).not.toContain("unsafe-eval");
    expect(directive("script-src")).not.toContain("unsafe-inline");
    expect(directive("frame-src")).toBe("frame-src 'none'");
    expect(directive("form-action")).toBe("form-action 'none'");
    expect(directive("base-uri")).toBe("base-uri 'none'");
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(directive("img-src")).toBe("img-src data: blob:");

    // The hashes are of exactly what the page inlines.
    const script = /<script>([\s\S]*)<\/script>/.exec(out.built.html)?.[1] ?? "";
    const style = /<style>([\s\S]*?)<\/style>/.exec(out.built.html)?.[1] ?? "";
    expect(out.built.scriptHash).toBe(`sha256-${createHash("sha256").update(script).digest("base64")}`);
    expect(out.built.styleHash).toBe(`sha256-${createHash("sha256").update(style).digest("base64")}`);
  });

  it("add the usual hardening headers", async () => {
    const headers = appPageHeaders({ scriptHash: "sha256-a", styleHash: "sha256-b" });
    expect(headers["content-type"]).toContain("text/html");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["permissions-policy"]).toContain("camera=()");
    expect(headers["content-security-policy"]).toContain("connect-src 'none'");
  });
});
