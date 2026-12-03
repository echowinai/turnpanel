import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/** The App SDK's widget classes, as the host draws them and as an app's base stylesheet does. */
const classes = (css: string) => new Set(css.match(/\.tp-w(?:idget)?[a-z-]*/g) ?? []);

it("styles every compact widget building block in both the host and the apps' base stylesheet", () => {
  const host = classes(readFileSync(join(process.cwd(), "apps/ui/src/index.css"), "utf8"));
  const apps = classes(readFileSync(join(process.cwd(), "apps/server/src/apps/base-stylesheet.ts"), "utf8"));
  const used = classes(
    readFileSync(join(process.cwd(), "packages/app-sdk/src/widgets.ts"), "utf8").replace(
      /className: "([^"]+)"/g,
      (_, names: string) =>
        names
          .split(" ")
          .map((n) => `.${n}`)
          .join(" "),
    ),
  );
  expect(used.size).toBeGreaterThan(10);
  for (const name of used) {
    expect(host, `index.css styles ${name}`).toContain(name);
    expect(apps, `base-stylesheet.ts styles ${name}`).toContain(name);
  }
  expect([...host].sort()).toEqual([...apps].sort());
});
