import { describe, expect, it } from "vitest";
import { mayTakeControlPolicy } from "./browser.js";

describe("who may take control of the browser", () => {
  it("lets a space admin take it any time", () => {
    expect(mayTakeControlPolicy({ role: "admin", personId: "usr_a", handoffJobOwner: undefined })).toBe(true);
    expect(mayTakeControlPolicy({ role: "admin", personId: "usr_a", handoffJobOwner: "usr_b" })).toBe(true);
  });

  it("lets the owner of the job that asked for a person take it", () => {
    expect(mayTakeControlPolicy({ role: "member", personId: "usr_b", handoffJobOwner: "usr_b" })).toBe(true);
  });

  it("does not let just anyone with act take it", () => {
    expect(mayTakeControlPolicy({ role: "member", personId: "usr_c", handoffJobOwner: "usr_b" })).toBe(false);
    expect(mayTakeControlPolicy({ role: "member", personId: "usr_c", handoffJobOwner: undefined })).toBe(
      false,
    );
  });

  it("never lets a viewer or a stranger take it", () => {
    expect(mayTakeControlPolicy({ role: "viewer", personId: "usr_b", handoffJobOwner: "usr_b" })).toBe(false);
    expect(mayTakeControlPolicy({ role: undefined, personId: "usr_b", handoffJobOwner: "usr_b" })).toBe(
      false,
    );
  });
});
