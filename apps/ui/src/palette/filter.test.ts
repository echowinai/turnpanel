import type { preferencesTools } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { createPaletteSearch, frecency, HALF_LIFE_MS, type PaletteItem, usageKey } from "./filter";

type SearchOpen = preferencesTools.SearchOpen;
type SearchItem = preferencesTools.SearchItem;
const now = 2_000_000_000_000;
const day = HALF_LIFE_MS / 14;

function job(id: string, label: string, spaceId: string): PaletteItem & { usage: SearchItem } {
  return { id, label, group: "Jobs", usage: { id, type: "job", spaceId } };
}

const weekly = job("weekly", "Draft weekly notes", "spc_garden");
const welcome = job("brief", "Draft winter notes", "spc_garden");
const draft = job("draft", "Draft", "spc_harbor");
const remote = job("remote", "Draft weekly notes", "spc_harbor");
const frequent = [0, 1, 2, 3, 4].map((days) => ({ ...weekly.usage, at: now - days * day }));
const old = Array.from({ length: 6 }, () => ({ ...weekly.usage, at: now - day * 84 }));

describe("offline ranking evaluation", () => {
  it.each<{
    query: string;
    history: SearchOpen[];
    candidates: PaletteItem[];
    spaceId?: string;
    wanted: string;
  }>([
    { query: "", history: frequent, candidates: [welcome, weekly], wanted: "weekly" },
    { query: "d", history: frequent, candidates: [welcome, weekly], wanted: "weekly" },
    { query: "dr", history: frequent, candidates: [welcome, weekly], wanted: "weekly" },
    { query: "draft", history: frequent, candidates: [weekly, draft], wanted: "draft" },
    {
      query: "draft weekly notes",
      history: [],
      spaceId: "spc_harbor",
      candidates: [weekly, remote],
      wanted: "remote",
    },
    {
      query: "dr",
      history: [...old, { ...welcome.usage, at: now }],
      candidates: [weekly, welcome],
      wanted: "brief",
    },
    { query: "dr", history: [], candidates: [weekly, welcome], wanted: "brief" },
    { query: "dr", history: frequent, candidates: [welcome], wanted: "brief" },
  ])("finds $wanted for '$query'", ({ query, history, candidates, spaceId, wanted }) => {
    expect(createPaletteSearch(candidates, frecency(history, now), { spaceId })(query)[0]?.item.id).toBe(
      wanted,
    );
  });
});

it("halves each open's contribution every 14 days and adds repeated opens", () => {
  const key = usageKey(weekly.usage);
  expect(
    frecency(
      [0, 1, 2].map((halfLives) => ({ ...weekly.usage, at: now - halfLives * HALF_LIFE_MS })),
      now,
    ).get(key),
  ).toBe(1 + 0.5 + 0.25);
});

it("keeps the same strong match across prefixes and yields the same order after backspacing", () => {
  const search = createPaletteSearch([welcome, weekly], frecency(frequent, now));
  const first = search("d").map((r) => r.item.id);
  for (const query of ["dr", "dra", "draft", "draft w", "draft we"]) {
    expect(search(query)[0]?.item.id).toBe("weekly");
  }
  expect(search("dr z")).toEqual([]);
  expect(search("d").map((r) => r.item.id)).toEqual(first);
});

it("uses type priors, pins, live state, and the open job as independent signals", () => {
  const candidates: PaletteItem[] = [
    { id: "file", label: "Draft", group: "Files" },
    { id: "space", label: "Draft", group: "Spaces" },
    draft,
  ];
  expect(createPaletteSearch(candidates)("dra").map((r) => r.item.id)).toEqual(["draft", "space", "file"]);
  expect(createPaletteSearch([{ ...weekly, pinned: true }, remote])("draft weekly")[0]?.item.id).toBe(
    "weekly",
  );
  expect(
    createPaletteSearch([weekly, { ...remote, status: { look: "attention", label: "Needs you" } }])(
      "draft weekly",
    )[0]?.item.id,
  ).toBe("remote");
  expect(
    createPaletteSearch(
      [
        { id: "other", group: "Terminals", label: "Shell" },
        { id: "attached", group: "Terminals", label: "Shell", jobId: "weekly" },
      ],
      undefined,
      { jobId: "weekly" },
    )("sh")[0]?.item.id,
  ).toBe("attached");
});

it("can refine a match beyond the first page of results", () => {
  const items = Array.from({ length: 3000 }, (_, i) => job(`job_${i}`, `Task ${i}`, "spc_garden"));
  const search = createPaletteSearch(items);
  expect(search("t")).toHaveLength(24);
  expect(search("task 2999")[0]?.item.id).toBe("job_2999");
});
