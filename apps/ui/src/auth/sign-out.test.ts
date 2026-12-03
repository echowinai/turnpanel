import { afterEach, describe, expect, it, vi } from "vitest";
import { readComposerDraft, resetComposerDraftsForTests, writeComposerDraft } from "../composer/drafts";
import { announceSignOut, forgetPersonData, onSignOutElsewhere } from "./sign-out";

describe("forgetting the person at sign-out", () => {
  afterEach(() => {
    window.localStorage.clear();
    resetComposerDraftsForTests();
  });

  it("clears what was kept for the person and keeps this device's preferences", () => {
    const kept = {
      "turnpanel.ui.theme": "dark",
      "turnpanel.ui.shortcuts": "{}",
      "turnpanel.ui.usr_sam.panelSections.v2": "{}",
    };
    const gone = {
      "turnpanel.drafts.composer": "{}",
      "turnpanel.alwaysAllowConfirmed": "[]",
      "tp.slash.recent": "[]",
      "turnpanel.recent-folders.spc_alpha": "[]",
      "turnpanel.terminal.tabs.spc_alpha": "{}",
      "turnpanel.ui.usr_sam.widgets.usage": "{}",
    };
    for (const [k, v] of Object.entries({ ...kept, ...gone })) window.localStorage.setItem(k, v);
    forgetPersonData();
    for (const k of Object.keys(gone)) expect(window.localStorage.getItem(k)).toBeNull();
    for (const [k, v] of Object.entries(kept)) expect(window.localStorage.getItem(k)).toBe(v);
  });

  it("forgets unsent composer text held in memory too", () => {
    writeComposerDraft("job:job_run", { text: "the launch is on Friday", pastes: [] });
    expect(readComposerDraft("job:job_run").text).toBe("the launch is on Friday");
    forgetPersonData();
    expect(readComposerDraft("job:job_run").text).toBe("");
  });
});

describe("signing out in another tab", () => {
  it("is heard by every other tab", async () => {
    const heard = vi.fn();
    const stop = onSignOutElsewhere(heard);
    announceSignOut();
    await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce());
    stop();
  });
});
