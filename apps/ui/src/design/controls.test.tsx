import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Check, RadioGroup, Select, Switch } from "./controls";

const ROLES = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin", hint: "Manages the space" },
  { value: "", label: "No role" },
];

function Roles({ initial = "member" }: { initial?: string }) {
  const [role, setRole] = useState(initial);
  return (
    <>
      <Select label="Role" value={role} options={ROLES} onValueChange={setRole} />
      <output>{role === "" ? "none" : role}</output>
    </>
  );
}

describe("Select", () => {
  it("shows the chosen label and changes on a click", async () => {
    render(<Roles />);
    const box = screen.getByRole("combobox", { name: "Role" });
    expect(box).toHaveTextContent("Member");
    await userEvent.click(box);
    await userEvent.click(await screen.findByRole("option", { name: /Admin/ }));
    expect(screen.getByRole("status")).toHaveTextContent("admin");
    expect(box).toHaveTextContent("Admin");
  });

  it("carries an empty-string value", async () => {
    render(<Roles />);
    await userEvent.click(screen.getByRole("combobox", { name: "Role" }));
    await userEvent.click(await screen.findByRole("option", { name: "No role" }));
    expect(screen.getByRole("status")).toHaveTextContent("none");
  });

  it("opens and chooses from the keyboard", async () => {
    render(<Roles />);
    screen.getByRole("combobox", { name: "Role" }).focus();
    await userEvent.keyboard("{Enter}{ArrowDown}{Enter}");
    expect(screen.getByRole("status")).toHaveTextContent("admin");
  });
});

describe("Check and Switch", () => {
  function Both() {
    const [a, setA] = useState(false);
    const [b, setB] = useState(true);
    return (
      <>
        <Check label="Show archived" checked={a} onCheckedChange={setA} />
        <Switch label="Enabled" checked={b} onCheckedChange={setB} />
      </>
    );
  }

  it("toggle with a click on the control or its label, and by keyboard", async () => {
    render(<Both />);
    const check = screen.getByRole("checkbox", { name: "Show archived" });
    expect(check).not.toBeChecked();
    await userEvent.click(screen.getByText("Show archived"));
    expect(check).toBeChecked();
    const on = screen.getByRole("switch", { name: "Enabled" });
    expect(on).toBeChecked();
    on.focus();
    await userEvent.keyboard(" ");
    expect(on).not.toBeChecked();
  });
});

describe("RadioGroup", () => {
  function Policy({ variant }: { variant: "rows" | "segmented" }) {
    const [v, setV] = useState("open");
    return (
      <RadioGroup
        label="Network policy"
        variant={variant}
        value={v}
        onValueChange={setV}
        options={[
          { value: "open", label: "Open", hint: "Any address" },
          { value: "allow", label: "Allow-list" },
        ]}
      />
    );
  }

  it.each(["rows", "segmented"] as const)("chooses one option as %s", async (variant) => {
    render(<Policy variant={variant} />);
    expect(screen.getByRole("radio", { name: /Open/ })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /Allow-list/ }));
    expect(screen.getByRole("radio", { name: /Allow-list/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Open/ })).not.toBeChecked();
  });
});
