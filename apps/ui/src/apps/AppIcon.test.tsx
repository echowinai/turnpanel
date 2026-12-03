import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppIcon } from "./AppIcon";

describe("an app's icon tile", () => {
  it("draws the app's picture as an image cropped to the tile", () => {
    const { container } = render(
      <AppIcon name="Budget" iconUrl="/app-icon/spc_1/app_1?v=1" className="size-7 rounded-md" />,
    );
    const img = container.querySelector("img");
    expect(img).toHaveAttribute("src", "/app-icon/spc_1/app_1?v=1");
    expect(img).toHaveClass("object-cover");
    expect(container.firstElementChild).toHaveClass("overflow-hidden", "rounded-md");
  });

  it("shows the first letter when the app has no icon", () => {
    const { container } = render(<AppIcon name="budget" iconUrl={null} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container).toHaveTextContent("B");
  });

  it("falls back to the letter when the picture fails to load, and tries a new picture again", () => {
    const { container, rerender } = render(<AppIcon name="Budget" iconUrl="/app-icon/a?v=1" />);
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container).toHaveTextContent("B");
    rerender(<AppIcon name="Budget" iconUrl="/app-icon/a?v=2" />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/app-icon/a?v=2");
  });
});
