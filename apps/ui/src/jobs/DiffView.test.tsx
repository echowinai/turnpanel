import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffView, diffLines } from "./DiffView";

describe("the diff view", () => {
  it("drops the file header lines of a unified diff and counts added and removed lines", () => {
    const unified = "--- a/x.md\n+++ b/x.md\n@@ -1,2 +1,2 @@\n-old\n+new\n same";
    expect(diffLines({ path: "x.md", unified })?.map((l) => l.kind)).toEqual(["hunk", "del", "add", "same"]);
    render(<DiffView diff={{ path: "x.md", unified }} />);
    expect(screen.getByText("x.md")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("-1")).toBeInTheDocument();
  });

  it("keeps a removed line that starts with dashes once the hunk has begun", () => {
    const lines = diffLines({ path: "q.sql", unified: "@@ -1 +1 @@\n--- a comment\n+-- b comment" });
    expect(lines?.map((l) => l.kind)).toEqual(["hunk", "same", "add"]);
  });
});
