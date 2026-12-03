import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { Segmented } from "./segmented";

it("moves selection and focus together across the ends of the tab list", async () => {
  function Tabs() {
    const [value, setValue] = useState("one");
    return (
      <Segmented
        label="Views"
        segments={[
          { id: "one", label: "One" },
          { id: "two", label: "Two" },
        ]}
        value={value}
        onChange={setValue}
      />
    );
  }
  render(<Tabs />);
  const user = userEvent.setup();
  await user.tab();
  expect(screen.getByRole("tab", { name: "One" })).toHaveFocus();
  for (const [key, name] of [
    ["ArrowLeft", "Two"],
    ["ArrowRight", "One"],
    ["End", "Two"],
    ["Home", "One"],
  ] as const) {
    await user.keyboard(`{${key}}`);
    expect(screen.getByRole("tab", { name, selected: true })).toHaveFocus();
  }
});
