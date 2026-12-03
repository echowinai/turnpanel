import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSER_DRAFT_MAX_AGE_MS,
  COMPOSER_DRAFT_MAX_COUNT,
  COMPOSER_DRAFT_WRITE_DEBOUNCE_MS,
  COMPOSER_DRAFTS_STORAGE_KEY,
  clearComposerDraft,
  flushComposerDrafts,
  jobDraftKey,
  newJobDraftKey,
  readComposerDraft,
  resetComposerDraftsForTests,
  writeComposerDraft,
} from "./drafts";

const paste = { id: "p1", text: "pasted", labelIndex: 1, createdAt: 5 };

beforeEach(() => {
  window.localStorage.clear();
  vi.useRealTimers();
  resetComposerDraftsForTests();
});

describe("composer drafts", () => {
  it("keeps text, pastes and the caret per key, in memory at once", () => {
    writeComposerDraft(jobDraftKey("a"), {
      text: "hello",
      pastes: [paste],
      selectionStart: 2,
      selectionEnd: 4,
    });
    writeComposerDraft(newJobDraftKey("s"), { text: "other", pastes: [] });
    expect(readComposerDraft(jobDraftKey("a"))).toMatchObject({
      text: "hello",
      pastes: [paste],
      selectionStart: 2,
    });
    expect(readComposerDraft(newJobDraftKey("s")).text).toBe("other");
    expect(readComposerDraft(jobDraftKey("none")).text).toBe("");
  });

  it("writes storage a moment later, and a fresh page reads it back", () => {
    vi.useFakeTimers();
    writeComposerDraft("job:a", { text: "survives", pastes: [] });
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
    vi.advanceTimersByTime(COMPOSER_DRAFT_WRITE_DEBOUNCE_MS + 1);
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toContain("survives");
    resetComposerDraftsForTests();
    expect(readComposerDraft("job:a").text).toBe("survives");
  });

  it("removes the entry when the draft is cleared or empties, so nothing stale remains", () => {
    writeComposerDraft("job:a", { text: "x", pastes: [] });
    flushComposerDrafts();
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).not.toBeNull();
    writeComposerDraft("job:a", { text: "", pastes: [] });
    flushComposerDrafts();
    expect(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toBeNull();
    writeComposerDraft("job:b", { text: "y", pastes: [] });
    clearComposerDraft("job:b");
    expect(readComposerDraft("job:b").text).toBe("");
  });

  it("drops drafts older than 90 days and caps the count, oldest first", () => {
    const now = 1_800_000_000_000;
    resetComposerDraftsForTests(() => now);
    writeComposerDraft("job:old", {
      text: "old",
      pastes: [],
      updatedAt: now - COMPOSER_DRAFT_MAX_AGE_MS - 1,
    });
    for (let i = 0; i < COMPOSER_DRAFT_MAX_COUNT + 2; i++)
      writeComposerDraft(`job:${i}`, { text: `t${i}`, pastes: [], updatedAt: now - 1000 + i });
    flushComposerDrafts();
    resetComposerDraftsForTests(() => now);
    expect(readComposerDraft("job:old").text).toBe("");
    expect(readComposerDraft("job:0").text).toBe("");
    expect(readComposerDraft("job:1").text).toBe("");
    expect(readComposerDraft(`job:${COMPOSER_DRAFT_MAX_COUNT + 1}`).text).not.toBe("");
  });

  it("ignores stored junk instead of failing", () => {
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, "{not json");
    resetComposerDraftsForTests();
    expect(readComposerDraft("job:a").text).toBe("");
    window.localStorage.setItem(
      COMPOSER_DRAFTS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        drafts: {
          "job:a": { text: 5, pastes: "no" },
          "job:b": { text: "ok", pastes: [{ id: "", text: "x" }] },
        },
      }),
    );
    resetComposerDraftsForTests();
    expect(readComposerDraft("job:a").text).toBe("");
    expect(readComposerDraft("job:b")).toMatchObject({ text: "ok", pastes: [] });
  });
});
