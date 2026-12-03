import { describe, expect, it } from "vitest";
import {
  AVATAR_TONE_COUNT,
  avatarImageSrc,
  personInitials,
  personToneClass,
  personToneIndex,
  squareCropRect,
} from "./avatar-model";

describe("avatar initials", () => {
  it("takes the first and last name, or the email's local part", () => {
    expect(personInitials("Sam Rivera")).toBe("SR");
    expect(personInitials("Priya Anjali Shah")).toBe("PS");
    expect(personInitials("sam")).toBe("SA");
    expect(personInitials("", "priya.shah@example.org")).toBe("PS");
    expect(personInitials(null, null)).toBe("?");
  });
});

describe("avatar tone", () => {
  it("is stable for a person and always one of the tones", () => {
    expect(personToneIndex("usr_a")).toBe(personToneIndex("usr_a"));
    for (const id of ["usr_a", "usr_b", "usr_c", "usr_dd", "x"]) {
      expect(personToneIndex(id)).toBeGreaterThanOrEqual(0);
      expect(personToneIndex(id)).toBeLessThan(AVATAR_TONE_COUNT);
    }
    expect(personToneClass("usr_a")).toMatch(/^person-tone person-tone-\d$/);
  });
});

describe("avatar photos", () => {
  it("draws only small data images, never a link", () => {
    expect(avatarImageSrc("data:image/jpeg;base64,AAAA")).not.toBeNull();
    expect(avatarImageSrc("https://example.org/a.png")).toBeNull();
    expect(avatarImageSrc("data:image/svg+xml;base64,AAAA")).toBeNull();
    expect(avatarImageSrc(null)).toBeNull();
  });

  it("crops the largest centred square", () => {
    expect(squareCropRect(400, 200)).toEqual({ sx: 100, sy: 0, side: 200 });
    expect(squareCropRect(100, 300)).toEqual({ sx: 0, sy: 100, side: 100 });
  });
});
