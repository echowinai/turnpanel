import { describe, expect, it } from "vitest";
import { splitTitleEmoji } from "./title-emoji";

describe("splitTitleEmoji", () => {
  it("splits a leading emoji and a space off the name", () => {
    expect(splitTitleEmoji("📊 Quarterly report")).toEqual({ emoji: "📊", label: "Quarterly report" });
    expect(splitTitleEmoji("🇮🇪 Dublin trip")).toEqual({ emoji: "🇮🇪", label: "Dublin trip" });
  });
  it("leaves other titles alone", () => {
    expect(splitTitleEmoji("Quarterly report")).toEqual({ emoji: null, label: "Quarterly report" });
    expect(splitTitleEmoji("📊")).toEqual({ emoji: null, label: "📊" });
    expect(splitTitleEmoji("📊Report")).toEqual({ emoji: null, label: "📊Report" });
  });
  it("splits off keycaps, tagged flags and skin-toned emoji whole", () => {
    expect(splitTitleEmoji("1\uFE0F\u20E3 Step one")).toEqual({ emoji: "1\uFE0F\u20E3", label: "Step one" });
    const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
    expect(splitTitleEmoji(`${england} Match`)).toEqual({ emoji: england, label: "Match" });
    expect(splitTitleEmoji("\u{1F44B}\u{1F3FD} Hello")).toEqual({
      emoji: "\u{1F44B}\u{1F3FD}",
      label: "Hello",
    });
  });
});
