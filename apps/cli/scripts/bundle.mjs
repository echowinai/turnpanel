// Bundles the CLI and everything it imports into one file, dist/turnpanel.mjs, for the base image: each space runs
// it with the image's own Node (cli.md section 6). Run after `tsc -b`.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
await build({
  entryPoints: [`${root}dist/main.js`],
  outfile: `${root}dist/turnpanel.mjs`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Bundled CommonJS dependencies still call require().
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: "warning",
});
