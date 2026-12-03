import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearComposerDraft,
  newJobDraftKey,
  resetComposerDraftsForTests,
  writeComposerDraft,
  writeDraftFiles,
} from "../composer/drafts";
import {
  forgetNewJobChoice,
  type NewJobChoice,
  rememberedNewJobChoice,
  useNewJobChoice,
  useNewJobDraft,
  usePublishNewJobChoice,
} from "./new-job-draft";

describe("the new job's choice in the sidebar", () => {
  it("follows what the new-job page picks and clears when it closes", () => {
    const row = renderHook(() => useNewJobChoice("spc_marketing"));
    expect(row.result.current).toBeUndefined();
    const page = renderHook(
      ({ choice }: { choice: NewJobChoice | null }) => usePublishNewJobChoice("spc_marketing", choice),
      {
        initialProps: { choice: { harness: "claude-code", model: null } as NewJobChoice | null },
      },
    );
    row.rerender();
    expect(row.result.current).toEqual({ harness: "claude-code", model: null });
    page.rerender({ choice: { harness: "codex", model: "gpt-5.5" } });
    row.rerender();
    expect(row.result.current).toEqual({ harness: "codex", model: "gpt-5.5" });
    page.unmount();
    row.rerender();
    expect(row.result.current).toBeUndefined();
  });
});

describe("a new job's unsent draft", () => {
  const space = "spc_drafts";
  const key = newJobDraftKey(space);
  beforeEach(() => resetComposerDraftsForTests());

  it("keeps the page's choice after it closes while the draft holds anything, and gives it back on return", () => {
    writeComposerDraft(key, { text: "connect support inbox", pastes: [] });
    const page = renderHook(() => usePublishNewJobChoice(space, { harness: "codex", model: "gpt-6.2-sol" }));
    page.unmount();
    const row = renderHook(() => useNewJobChoice(space));
    expect(row.result.current).toEqual({ harness: "codex", model: "gpt-6.2-sol" });
    expect(rememberedNewJobChoice(space)).toEqual({ harness: "codex", model: "gpt-6.2-sol" });

    clearComposerDraft(key);
    expect(rememberedNewJobChoice(space)).toBeUndefined();
    forgetNewJobChoice(space);
    row.rerender();
    expect(row.result.current).toBeUndefined();
  });

  it("names the draft by its first line typed, follows edits, and is gone once cleared", async () => {
    const draft = renderHook(() => useNewJobDraft(space));
    expect(draft.result.current).toBeNull();
    act(() => writeComposerDraft(key, { text: "\n  btw lets connect support\nmore detail", pastes: [] }));
    await waitFor(() => expect(draft.result.current).toBe("btw lets connect support"));
    act(() => writeComposerDraft(key, { text: "", pastes: [] }));
    await waitFor(() => expect(draft.result.current).toBeNull());
    act(() => writeDraftFiles(key, [{ file: new File(["x"], "a.txt") }]));
    await waitFor(() => expect(draft.result.current).toBe(""));
    act(() => clearComposerDraft(key));
    await waitFor(() => expect(draft.result.current).toBeNull());
  });
});
