// Copies non-TypeScript files that modules read from beside themselves (import.meta.url) into dist.
import { cpSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src", import.meta.url));
const dist = fileURLToPath(new URL("../dist", import.meta.url));
const assets = /\.(txt|json|sql|md|ps1)$/;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (assets.test(name) && !name.endsWith(".test.json") && !path.includes(`${sep}fixtures${sep}`)) {
      cpSync(path, join(dist, relative(src, path)));
    }
  }
}
walk(src);
cpSync(join(src, "services/desktop"), join(dist, "services/desktop"), { recursive: true });
