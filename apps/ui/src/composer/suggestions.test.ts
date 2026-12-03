import { describe, expect, it } from "vitest";
import { suggestionShow, suggestionWentStale } from "./suggestions";

const offer = { key: "trn_1:9", items: ["Now add tests for it", "Explain the change"] };
const empty = {
  offer,
  prefill: true,
  text: "",
  pastes: 0,
  attachments: 0,
  savedDraft: false,
  settled: false,
};

describe("suggested replies", () => {
  it("are typed into an empty composer by default", () => {
    expect(suggestionShow(empty)).toBe("fill");
  });

  it("never replace what the person typed, pasted or attached, or a saved draft", () => {
    expect(suggestionShow({ ...empty, text: "Actually" })).toBe("none");
    expect(suggestionShow({ ...empty, text: " " })).toBe("none");
    expect(suggestionShow({ ...empty, pastes: 1 })).toBe("none");
    expect(suggestionShow({ ...empty, attachments: 1 })).toBe("none");
    expect(suggestionShow({ ...empty, savedDraft: true })).toBe("none");
  });

  it("show nothing when the person turned filling in off, or once one was filled in or cleared", () => {
    expect(suggestionShow({ ...empty, prefill: false })).toBe("none");
    expect(suggestionShow({ ...empty, settled: true })).toBe("none");
  });

  it("show nothing without a fresh suggestion", () => {
    expect(suggestionShow({ ...empty, offer: null })).toBe("none");
    expect(suggestionShow({ ...empty, offer: { key: "k", items: [] } })).toBe("none");
  });

  it("go stale when the job moves on while the suggestion is untouched, and stay once edited", () => {
    const filled = { key: offer.key, text: "Now add tests for it" };
    expect(suggestionWentStale(filled, filled.text, offer)).toBe(false);
    expect(suggestionWentStale(filled, filled.text, null)).toBe(true);
    expect(suggestionWentStale(filled, filled.text, { key: "trn_2:20", items: ["Deploy"] })).toBe(true);
    expect(suggestionWentStale(filled, "Now add tests for it, then lint", null)).toBe(false);
    expect(suggestionWentStale(null, "", null)).toBe(false);
  });
});
