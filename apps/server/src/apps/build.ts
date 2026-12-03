import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { build, type Message, type Plugin } from "esbuild";
import { hostStylesheet } from "./base-stylesheet.js";
import { HOST_SCRIPT_HASHES } from "./host-scripts.js";
import type { AppManifest } from "./manifest.js";

/** The bundle budget (apps.md §4). */
export const BUNDLE_BUDGET_BYTES = 5 * 1024 * 1024;

/** Licences an app's dependencies may carry (apps.md §4): permissive ones. An SPDX `OR` passes if any side does. */
const ALLOWED_LICENCES = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD",
  "ISC",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "CC-BY-4.0",
  "Unlicense",
  "Zlib",
  "Python-2.0",
  "MPL-2.0",
  "WTFPL",
]);

export function licenceAllowed(spdx: string): boolean {
  const text = spdx.replace(/[()]/g, " ").trim();
  if (!text) return false;
  return text
    .split(/\s+OR\s+/i)
    .some((alt) =>
      alt.split(/\s+AND\s+/i).every((part) => ALLOWED_LICENCES.has(part.trim().replace(/\+$/, ""))),
    );
}

export interface DependencyInfo {
  name: string;
  version: string;
  license: string;
}

export interface BuiltApp {
  /** One self-contained HTML document: tokens, base stylesheet, the app's CSS and its script, all inline. */
  html: string;
  bytes: number;
  scriptHash: string;
  styleHash: string;
  dependencies: DependencyInfo[];
  /** What the host put around the app's code: see `appRuntimeId`. */
  runtime: string;
  /** The app's own files that went into the build (relative to its folder) and a digest of them with the manifest. */
  sources: { files: string[]; digest: string };
}

export type BuildOutcome =
  | { ok: true; built: BuiltApp; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

/** What bundled libraries read to choose their production build; this is a replacement in the app's code, not a read of ours. */
const NODE_ENV_KEY = ["process", "env", "NODE_ENV"].join(".");

const require = createRequire(import.meta.url);

interface HostPackages {
  aliases: Record<string, string>;
  /** Folders esbuild may read outside the app: the host's node_modules, where React and the SDK live. */
  roots: string[];
}

let hostPackages: HostPackages | undefined;

function host(): HostPackages {
  if (hostPackages) return hostPackages;
  const reactDir = dirname(realpathSync(require.resolve("react/package.json")));
  const reactDomDir = dirname(realpathSync(require.resolve("react-dom/package.json")));
  const sdkDist = dirname(realpathSync(require.resolve("@turnpanel/app-sdk")));
  const uploadClient = realpathSync(require.resolve("@turnpanel/api/upload"));
  const uploadPolicy = join(dirname(uploadClient), "upload-policy.js");
  const nodeModulesOf = (dir: string) => {
    const marker = `${sep}node_modules${sep}`;
    // The outermost one: with pnpm, React's own dependencies sit in a sibling folder of the .pnpm store.
    const at = dir.indexOf(marker);
    return at >= 0 ? dir.slice(0, at + marker.length - 1) : dir;
  };
  // pnpm keeps packages under node_modules/.pnpm, so the roots are the node_modules folders themselves.
  hostPackages = {
    // One copy of React for the host and the app, or hooks break.
    aliases: { react: reactDir, "react-dom": reactDomDir, "@turnpanel/app-sdk": sdkDist },
    roots: [
      ...new Set([
        nodeModulesOf(reactDir),
        nodeModulesOf(reactDomDir),
        sdkDist,
        dirname(sdkDist),
        uploadClient,
        uploadPolicy,
      ]),
    ],
  };
  return hostPackages;
}

let runtimeId: string | undefined;

/**
 * Names the host's part of every build: the SDK's code (hooks, runtime, client), React and the base stylesheet.
 * A built app carries the one it was built with, so the server can tell an installed app built on an older runtime
 * and rebuild it from the same source (AppService.refreshBuild), without anyone editing the app.
 */
export function appRuntimeId(): string {
  if (runtimeId) return runtimeId;
  const { aliases } = host();
  const hash = createHash("sha256");
  const sdkDist = aliases["@turnpanel/app-sdk"] as string;
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
      .filter((f) => f.endsWith(".js") && !/\.test\.js$/.test(f));
  for (const file of walk(sdkDist).sort()) {
    hash
      .update(`${relative(sdkDist, file)}\0`)
      .update(readFileSync(file))
      .update("\0");
  }
  for (const pkg of ["react", "react-dom"]) {
    const json = JSON.parse(readFileSync(join(aliases[pkg] as string, "package.json"), "utf8")) as {
      version?: string;
    };
    hash.update(`${pkg}@${json.version ?? ""}\0`);
  }
  const uploadClient = realpathSync(require.resolve("@turnpanel/api/upload"));
  hash.update(readFileSync(uploadClient));
  hash.update(readFileSync(join(dirname(uploadClient), "upload-policy.js")));
  hash.update(hostStylesheet());
  runtimeId = hash.digest("hex").slice(0, 16);
  return runtimeId;
}

/** A digest of an app's own files and its manifest.json, as they are on disk now. A missing file changes it. */
export function appSourceDigest(projectDir: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of ["manifest.json", ...files]) {
    hash.update(`${file}\0`);
    try {
      hash.update(readFileSync(join(projectDir, file)));
    } catch {
      hash.update("\u0000missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * esbuild resolves every import through here. An app may import its own files and what is installed in its own
 * folder, never a path that climbs out to the host (a relative `../../..` would otherwise bundle any readable
 * file into a page the app controls).
 */
function guard(projectRoot: string, hostRoots: readonly string[]): Plugin {
  return {
    name: "turnpanel-guard",
    setup(b) {
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.guarded || args.kind === "entry-point") return undefined;
        if (/^(data|https?):/.test(args.path)) {
          return {
            errors: [
              {
                text: `${args.path} can't be loaded: nothing loads from the network, so put it in the app's folder or install it as a dependency.`,
              },
            ],
          };
        }
        const resolved = await b.resolve(args.path, {
          kind: args.kind,
          resolveDir: args.resolveDir,
          importer: args.importer,
          namespace: args.namespace,
          pluginData: { guarded: true },
        });
        if (resolved.errors.length > 0 || resolved.external || !resolved.path) return resolved;
        let real = resolved.path;
        try {
          real = realpathSync(resolved.path);
        } catch {
          // A missing file is esbuild's to report.
        }
        if (inside(real, projectRoot) || hostRoots.some((r) => inside(real, r))) return resolved;
        return {
          errors: [
            {
              text: `${args.path} is outside the app's folder. An app can import its own files and its npm dependencies, nothing else.`,
            },
          ],
        };
      });
    },
  };
}

function describe(message: Message, projectRoot: string): string {
  const where = message.location
    ? ` (${message.location.file.replace(`${projectRoot}${sep}`, "")}:${message.location.line})`
    : "";
  return `${message.text}${where}`;
}

function packageOf(file: string): { name: string; dir: string } | undefined {
  const marker = `${sep}node_modules${sep}`;
  const at = file.lastIndexOf(marker);
  if (at < 0) return undefined;
  const rest = file.slice(at + marker.length).split(sep);
  const name = rest[0]?.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
  if (!name) return undefined;
  return { name, dir: file.slice(0, at + marker.length) + name.split("/").join(sep) };
}

function readLicence(pkg: { license?: unknown; licenses?: unknown }): string {
  if (typeof pkg.license === "string") return pkg.license;
  if (
    pkg.license &&
    typeof pkg.license === "object" &&
    typeof (pkg.license as { type?: string }).type === "string"
  ) {
    return (pkg.license as { type: string }).type;
  }
  if (Array.isArray(pkg.licenses)) {
    return (pkg.licenses as { type?: string }[])
      .map((l) => l.type ?? "")
      .filter(Boolean)
      .join(" OR ");
  }
  return "UNKNOWN";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function sha256(text: string): string {
  return `sha256-${createHash("sha256").update(text, "utf8").digest("base64")}`;
}

/**
 * Builds an app's folder into one HTML document (apps.md §4): its entry, default-exporting a React component,
 * bundled with esbuild beside the SDK and a copy of React shared with the host. Nothing loads from the network
 * at runtime, and nothing outside the app's folder gets in.
 */
export async function buildApp(projectDir: string, manifest: AppManifest): Promise<BuildOutcome> {
  const projectRoot = realpathSync(projectDir);
  const warnings: string[] = [];
  const entry = join(projectRoot, manifest.entry);
  if (!existsSync(entry)) {
    return {
      ok: false,
      errors: [
        `The entry ${manifest.entry} doesn't exist. Create it with apps.write, and default-export a React component.`,
      ],
      warnings,
    };
  }
  const { aliases, roots } = host();
  let result: Awaited<ReturnType<typeof build>>;
  try {
    result = await build({
      stdin: {
        contents: `import App from ${JSON.stringify(`./${manifest.entry}`)};\nimport { start } from "@turnpanel/app-sdk/runtime";\nstart(App);\n`,
        resolveDir: projectRoot,
        sourcefile: "turnpanel-entry.js",
        loader: "js",
      },
      bundle: true,
      write: false,
      metafile: true,
      outdir: join(projectRoot, ".out"),
      format: "iife",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      minify: true,
      legalComments: "none",
      logLevel: "silent",
      absWorkingDir: projectRoot,
      alias: aliases,
      define: { [NODE_ENV_KEY]: '"production"' },
      loader: {
        ".js": "jsx",
        ".mjs": "jsx",
        ".svg": "dataurl",
        ".png": "dataurl",
        ".jpg": "dataurl",
        ".jpeg": "dataurl",
        ".gif": "dataurl",
        ".webp": "dataurl",
        ".woff": "dataurl",
        ".woff2": "dataurl",
        ".ttf": "dataurl",
        ".txt": "text",
        ".sql": "text",
      },
      plugins: [guard(projectRoot, roots)],
    });
  } catch (error) {
    const failure = error as { errors?: Message[]; warnings?: Message[] };
    return {
      ok: false,
      errors: (failure.errors ?? [{ text: String(error) } as Message]).map((m) => describe(m, projectRoot)),
      warnings: (failure.warnings ?? []).map((m) => describe(m, projectRoot)),
    };
  }
  for (const w of result.warnings) warnings.push(describe(w, projectRoot));

  const outputs = result.outputFiles ?? [];
  const js = outputs.find((f) => f.path.endsWith(".js"))?.text ?? "";
  const appCss = outputs.find((f) => f.path.endsWith(".css"))?.text ?? "";
  const errors: string[] = [];

  // What was bundled from node_modules, with licences.
  const dependencies = new Map<string, DependencyInfo>();
  const sourceFiles: string[] = [];
  for (const input of Object.keys(result.metafile?.inputs ?? {})) {
    const abs = join(projectRoot, input);
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      continue;
    }
    if (!inside(real, projectRoot)) continue;
    sourceFiles.push(relative(projectRoot, real).split(sep).join("/"));
    const pkg = packageOf(real);
    if (!pkg || dependencies.has(pkg.name)) continue;
    try {
      const json = JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8")) as {
        version?: string;
        license?: unknown;
        licenses?: unknown;
      };
      dependencies.set(pkg.name, {
        name: pkg.name,
        version: json.version ?? "0.0.0",
        license: readLicence(json),
      });
    } catch {
      dependencies.set(pkg.name, { name: pkg.name, version: "unknown", license: "UNKNOWN" });
    }
  }
  const dependencyList = [...dependencies.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const d of dependencyList) {
    if (!licenceAllowed(d.license)) {
      errors.push(
        `${d.name}@${d.version} has the licence ${d.license}, which isn't on the allow-list (MIT, Apache-2.0, BSD, ISC and similar). Use another package.`,
      );
    }
  }

  // The JS and CSS are inlined, so neither may contain the closing tag of its own element.
  const safeJs = js.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
  if (/<\/style/i.test(appCss))
    errors.push("The app's CSS contains </style, which can't be inlined safely. Remove it.");
  const style = `${hostStylesheet()}\n${appCss}`;
  const bytes = Buffer.byteLength(safeJs) + Buffer.byteLength(style);
  if (bytes > BUNDLE_BUDGET_BYTES) {
    errors.push(
      `The built app is ${(bytes / 1024 / 1024).toFixed(1)} MB, over the ${BUNDLE_BUDGET_BYTES / 1024 / 1024} MB limit. Drop a dependency or load less.`,
    );
  }
  if (errors.length > 0) return { ok: false, errors, warnings };

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(manifest.name)}</title>
<style>${style}</style>
</head>
<body>
<div id="root"></div>
<script>${safeJs}</script>
</body>
</html>
`;
  return {
    ok: true,
    built: {
      html,
      bytes,
      scriptHash: sha256(safeJs),
      styleHash: sha256(style),
      dependencies: dependencyList,
      runtime: appRuntimeId(),
      sources: { files: sourceFiles.sort(), digest: appSourceDigest(projectRoot, sourceFiles.sort()) },
    },
    warnings,
  };
}

/**
 * The policy an app's page is served with (apps.md §2): the page is sandboxed to an opaque origin, only its own
 * inline script and style and the host's own scripts (by hash) run, and `connect-src 'none'` leaves the host
 * bridge as the only way out.
 * Images, fonts and media may be `data:` or `blob:` only.
 */
export function appContentSecurityPolicy(built: Pick<BuiltApp, "scriptHash" | "styleHash">): string {
  return [
    "default-src 'none'",
    // The host's gesture, key and visibility relays (host-scripts.ts), then the app's own bundle.
    `script-src ${HOST_SCRIPT_HASHES.map((h) => `'${h}'`).join(" ")} '${built.scriptHash}'`,
    `style-src '${built.styleHash}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    // Forms are allowed so React's onSubmit runs; `form-action 'none'` above still stops any form sending data.
    "sandbox allow-scripts allow-forms",
  ].join("; ");
}

/** The headers every served app page carries. */
export function appPageHeaders(built: Pick<BuiltApp, "scriptHash" | "styleHash">): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": appContentSecurityPolicy(built),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "permissions-policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), display-capture=()",
    "cache-control": "private, no-cache",
  };
}
