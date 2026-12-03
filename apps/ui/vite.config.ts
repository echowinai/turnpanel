import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";

function serializeToolMeta(tool: {
  name: string;
  scope: string;
  access: string;
  accessFor?: unknown;
}): string {
  const fields = [
    `name:${JSON.stringify(tool.name)}`,
    `scope:${JSON.stringify(tool.scope)}`,
    `access:${JSON.stringify(tool.access)}`,
  ];
  if (typeof tool.accessFor === "function") {
    const fnSrc = tool.accessFor.toString();
    // Verify the serialized function parses cleanly without build-time syntax errors.
    new Function(`return (${fnSrc});`);
    fields.push(`accessFor:${fnSrc}`);
  }
  return `{${fields.join(",")}}`;
}

/**
 * The browser UI only reads `name`, `scope`, `access` and `accessFor` from tool definitions (never the
 * server-side Zod input/output schemas or harness descriptions). Projecting `src/api/tools.ts`,
 * `@turnpanel/api`'s `registry.js` and `actions.js` tool imports at build time keeps `@turnpanel/api` as
 * the single source of truth while stripping hundreds of kilobytes of server tool schemas from the initial
 * browser bundle.
 */
function slimUiTools(): Plugin {
  const toolsPath = resolve(import.meta.dirname, "src/api/tools.ts");
  const apiDistDir = resolve(import.meta.dirname, "../../packages/api/dist");
  const registryPath = join(apiDistDir, "registry.js");
  const actionsPath = join(apiDistDir, "actions.js");
  return {
    name: "turnpanel-slim-ui-tools",
    apply: "build",
    enforce: "pre",
    async load(id) {
      if (id === registryPath) {
        const apiMod = (await import("@turnpanel/api")) as unknown as {
          TOOLS: readonly { name: string; scope: string; access: string; accessFor?: unknown }[];
        };
        const list = apiMod.TOOLS.map((t) => serializeToolMeta(t)).join(",");
        return `export const TOOLS=[${list}];const BY_NAME=new Map(TOOLS.map((t)=>[t.name,t]));export function findTool(name){return BY_NAME.get(name);}\n`;
      }
      if (id !== toolsPath) return null;
      const src = readFileSync(toolsPath, "utf8");
      const [apiMod, nodeMod, voiceMod] = await Promise.all([
        import("@turnpanel/api"),
        import("@turnpanel/api/tools/nodes"),
        import("@turnpanel/api/tools/voice"),
      ]);
      const namespaces: Record<string, Record<string, unknown>> = {
        ...(apiMod as unknown as Record<string, Record<string, unknown>>),
        nodeTools: nodeMod as unknown as Record<string, unknown>,
        voiceTools: voiceMod as unknown as Record<string, unknown>,
      };
      const entries: string[] = [];
      for (const match of src.matchAll(/"([a-zA-Z0-9._-]+)"\s*:\s*([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*,/g)) {
        const [, key, ns, prop] = match;
        const tool = namespaces[ns as string]?.[prop as string] as
          | { name: string; scope: string; access: string; accessFor?: unknown }
          | undefined;
        if (!tool || typeof tool.scope !== "string" || typeof tool.access !== "string") {
          throw new Error(`turnpanel-slim-ui-tools: couldn't resolve ${ns}.${prop} for "${key}"`);
        }
        entries.push(`${JSON.stringify(key)}:${serializeToolMeta(tool)}`);
      }
      if (entries.length === 0)
        throw new Error("turnpanel-slim-ui-tools: found no entries in src/api/tools.ts");
      return `export const uiTools = {${entries.join(",")}};\n`;
    },
    async transform(code, id) {
      if (id !== actionsPath) return null;
      const importRe = /import\s*\{([^}]+)\}\s*from\s*["']\.\/tools\/([^"']+\.js)["'];?/g;
      const matches = [...code.matchAll(importRe)];
      if (matches.length === 0) return null;
      let out = code;
      for (const m of matches) {
        const [full, names, file] = m;
        const mod = (await import(join(apiDistDir, "tools", file as string))) as Record<string, unknown>;
        const decls: string[] = [];
        for (const raw of (names as string).split(",")) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const [orig, alias] = trimmed.split(/\s+as\s+/);
          const tool = mod[orig as string] as
            | { name: string; scope: string; access: string; accessFor?: unknown }
            | undefined;
          if (!tool || typeof tool.scope !== "string" || typeof tool.access !== "string") {
            throw new Error(`turnpanel-slim-ui-tools: couldn't resolve ${orig} from ./tools/${file}`);
          }
          decls.push(`const ${alias ?? orig}=${serializeToolMeta(tool)};`);
        }
        out = out.replace(full, decls.join(""));
      }
      return { code: out, map: null };
    },
  };
}

// The server owns every path under /api, /mcp and a space's port previews (api.md §1). In development the
// UI is served by Vite and those paths, including the WebSocket stream, go to it: the dev server on 7337
// unless TURNPANEL_UI_SERVER names another (a second server for tests or screenshots).
const DEFAULT_SERVER = "http://127.0.0.1:7337";

// Vite stands in for the server's front door in development, so a proxied request
// carries the server's origin: sign-in's origin check then accepts the UI whether it
// is opened on localhost or from another device on the network.
const asServer = (SERVER: string): ProxyOptions => ({
  target: SERVER,
  ws: true,
  // The browser's own address, so the server can tell a person at this computer from one elsewhere (it trusts
  // this only from a proxy on the same machine, which the dev script sets up).
  xfwd: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (req) => {
      if (req.getHeader("origin")) req.setHeader("origin", SERVER);
    });
    proxy.on("proxyReqWs", (req) => {
      if (req.getHeader("origin")) req.setHeader("origin", SERVER);
    });
  },
});

/**
 * Writes the build's revision into sw.js, so the installed app's shell cache is replaced by every new build
 * and old caches are deleted on activate. The revision is a hash of the emitted file names, which carry
 * content hashes.
 */
function shellRevision(): Plugin {
  let names: string[] = [];
  let outDir = "dist";
  return {
    name: "turnpanel-shell-revision",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      names = Object.keys(bundle).sort();
    },
    closeBundle() {
      const file = join(outDir, "sw.js");
      const revision = createHash("sha256").update(names.join("\n")).digest("hex").slice(0, 12);
      try {
        writeFileSync(file, readFileSync(file, "utf8").replace("__BUILD_REVISION__", revision));
      } catch {
        // No sw.js in the output: nothing to stamp.
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const proxy = asServer(
    loadEnv(mode, import.meta.dirname, "TURNPANEL_UI_").TURNPANEL_UI_SERVER || DEFAULT_SERVER,
  );
  return {
    plugins: [slimUiTools(), react(), tailwindcss(), shellRevision()],
    server: {
      // Reachable from other devices on the local network, like the dev server.
      host: true,
      // Every path the server answers itself (the service worker's LIVE list): built apps' pages, OAuth returns
      // and automation webhooks too, or the dev server answers them with its own page.
      proxy: {
        "/api": proxy,
        "/mcp": proxy,
        "/app-content/": proxy,
        "/app-icon/": proxy,
        "/oauth/": proxy,
        "/hooks/": proxy,
        "^/spaces/[^/]+/ports/": proxy,
        // The installed app's manifests and apple-touch icon carry the organization's name and logo.
        "^/manifest(-dark)?\\.webmanifest$": proxy,
        "^/apple-touch-icon": proxy,
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      rolldownOptions: {
        output: {
          codeSplitting: {
            minSize: 20_000,
            groups: [
              {
                name: "vendor-react",
                test: /node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/,
                priority: 30,
              },
              {
                name: "vendor-query",
                test: /node_modules[\\/]@tanstack[\\/]/,
                priority: 25,
              },
              {
                name: "vendor-radix",
                test: /node_modules[\\/](radix-ui|@radix-ui|@floating-ui|react-remove-scroll)[\\/]/,
                priority: 20,
              },
              {
                name: "vendor-motion",
                test: /node_modules[\\/](motion|motion-dom|motion-utils|framer-motion)[\\/]/,
                priority: 15,
              },
              {
                name: "app-shared",
                minShareCount: 2,
                test: /apps[\\/]ui[\\/]src[\\/](api|auth|shell|spaces[\\/](?!NewSpaceDialog|SpaceInviteDialog)|rail|sidebar|recents|design[\\/](?!EmojiPicker|emoji-data|IconField))[\\/]/,
                priority: 5,
              },
            ],
          },
        },
      },
    },
  };
});
