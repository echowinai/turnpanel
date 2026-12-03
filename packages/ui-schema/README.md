# @turnpanel/ui-schema

Surfaces: the one way an agent shows UI inside a job (`docs/specs/surfaces.md`). This package has no renderer
and no DOM. It holds:

- the **units** and their zod prop schemas (`UNIT_SPECS`), with no colour or CSS anywhere;
- `validateSurface(doc)`, which reports every problem at once with a path and a fix, and `describeIssues` for
  the message an agent gets back;
- **bindings** (`"$rows.0.name"` reads from `data`; `"$$5"` is a literal `$5`);
- `applyPatch(surface, patch)`, the semantics of `ui.update`;
- **inline tags** (`parseInlineTags(markdown)`, `tagToSurface(tag)`): `<button>`, `<options>`, `<image>`,
  `<video>`, `<app />`;
- **outcomes** and the four **trusted units** (`secret`, `connect`, `approve`, `setting`):
  `checkOutcome`, `describeOutcome`.

```ts
import { validateSurface } from "@turnpanel/ui-schema";

const result = validateSurface({
  version: 1,
  data: { rows: [{ name: "Ada", score: 3 }] },
  root: {
    type: "stack",
    children: [
      { type: "heading", text: "Results" },
      { type: "table", columns: [{ key: "name", label: "Name" }, { key: "score", label: "Score" }], rows: "$rows" },
    ],
  },
});
if (!result.ok) console.error(result.issues);
```

Limits are in `SURFACE_LIMITS`: 500 units, depth 12, 64 children per unit.
