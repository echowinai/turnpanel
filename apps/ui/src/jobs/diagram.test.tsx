import { render, screen, waitFor } from "@testing-library/react";
import { renderAsync } from "pele/lazy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Diagram } from "./diagram";

beforeEach(() => vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null));
afterEach(() => vi.restoreAllMocks());

describe("Markdown diagrams", () => {
  it.each([
    "flowchart LR\n A[Start] --> B[Finish]",
    "sequenceDiagram\n Alice->>Bob: Hello",
    "stateDiagram-v2\n [*] --> Ready",
    'pie\n "Complete" : 8\n "Pending" : 2',
  ])("renders Mermaid syntax without the Mermaid runtime: %s", async (source) => {
    const result = await renderAsync(source, { links: false, images: false });
    expect(result.svg).toContain("<svg");
  });

  it("falls back to readable source for unsupported input", async () => {
    render(<Diagram source="not a diagram" fallback={<pre>not a diagram</pre>} />);
    await waitFor(() => expect(screen.getByText("not a diagram")).toBeInTheDocument());
    expect(screen.queryByRole("figure")).not.toBeInTheDocument();
  });

  it("does not retain an old diagram while a new source is loading", async () => {
    const view = render(<Diagram source={"flowchart LR\n A-->B"} fallback={<pre>source</pre>} />);
    await screen.findByRole("figure", { name: "Diagram" });
    view.rerender(<Diagram source="unsupported diagram" fallback={<pre>new source</pre>} />);
    expect(screen.queryByRole("figure")).not.toBeInTheDocument();
    expect(screen.getByText("new source")).toBeInTheDocument();
  });

  it("keeps untrusted labels and links out of executable SVG content", async () => {
    render(
      <Diagram
        source={'flowchart LR\n A["<script>alert(1)</script>"] --> B[Safe]\n click B "javascript:alert(1)"'}
        fallback={<pre>source</pre>}
      />,
    );
    const figure = await screen.findByRole("figure", { name: "Diagram" });
    expect(figure.querySelector("script, foreignObject, a")).toBeNull();
    expect(figure.innerHTML).not.toMatch(/(?:href|onload|onerror)=["']?javascript:/i);
  });
});
