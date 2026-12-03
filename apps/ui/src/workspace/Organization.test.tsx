import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { renderPage } from "../testing/harness";
import { InstanceSection, OrganizationSection } from "./Organization";

const PNG = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "logo.png", { type: "image/png" });

describe("Settings > Organization > Logo", () => {
  const view = (logoUrl: string | null) => ({ name: "Northwind Studio", logoUrl, managed: [] });

  it("offers Upload with the name's first letter as the preview while there is no logo", async () => {
    renderPage(<OrganizationSection />, {
      tools: { "settings.get": () => view(null), "resources.get": () => ({ nodes: [{}] }) },
    });
    expect(await screen.findByRole("button", { name: "Upload" })).toBeInTheDocument();
    expect(screen.getByTestId("logo-preview")).toHaveTextContent("N");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("uploads a picked file as a data URL, then previews it with Replace and Remove", async () => {
    const saved: unknown[] = [];
    let logo: string | null = null;
    renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": () => view(logo),
        "settings.setLogo": (input) => {
          saved.push(input);
          logo = (input as { image: string | null }).image ? "/api/sign-in/logo?v=1" : null;
          return { logoUrl: logo };
        },
        "resources.get": () => ({ nodes: [{}] }),
      },
    });
    const input = await screen.findByLabelText("Choose a logo");
    await userEvent.upload(input, PNG);
    await waitFor(() => expect(saved).toHaveLength(1));
    expect((saved[0] as { image: string }).image).toMatch(/^data:image\/png;base64,/);
    expect(await screen.findByRole("button", { name: "Replace" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("logo-preview").querySelector("img")).toHaveAttribute(
        "src",
        "/api/sign-in/logo?v=1",
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(saved[1]).toEqual({ image: null }));
    expect(await screen.findByRole("button", { name: "Upload" })).toBeInTheDocument();
  });

  it("refuses a file of another type or over 512 KiB in words, without calling the server", async () => {
    const setLogo = vi.fn();
    renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": () => view(null),
        "settings.setLogo": setLogo,
        "resources.get": () => ({ nodes: [{}] }),
      },
    });
    const input = await screen.findByLabelText("Choose a logo");
    // userEvent filters by accept, so fire the change as a drag or a picker that ignores accept would.
    const gif = new File(["GIF89a"], "logo.gif", { type: "image/gif" });
    fireEvent.change(input, { target: { files: [gif] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("isn't a PNG, JPEG, WebP or SVG");
    const big = new File([new Uint8Array(600 * 1024)], "big.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [big] } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("the limit is 512 KiB"));
    expect(setLogo).not.toHaveBeenCalled();
  });

  it("shows the server's refusal (an unsafe SVG) as it is", async () => {
    renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": () => view(null),
        "settings.setLogo": () =>
          new ApiError("invalid_input", "That SVG contains a <script>. A logo is a picture only."),
        "resources.get": () => ({ nodes: [{}] }),
      },
    });
    const svg = new File(["<svg><script/></svg>"], "logo.svg", { type: "image/svg+xml" });
    await userEvent.upload(await screen.findByLabelText("Choose a logo"), svg);
    expect(await screen.findByRole("alert")).toHaveTextContent("A logo is a picture only.");
  });
});

describe("Settings > Organization", () => {
  it("renames the organization with settings.set and says how many machines it runs on", async () => {
    const saved: unknown[] = [];
    let name = "Northwind Studio";
    const view = () => ({ name, managed: [] });
    renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": view,
        "settings.set": (input) => {
          saved.push(input);
          name = (input as { name: string }).name;
          return view();
        },
        "resources.get": () => ({ nodes: [{}, {}] }),
      },
    });
    const box = await screen.findByLabelText("Organization name");
    expect(box).toHaveValue("Northwind Studio");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.clear(box);
    await userEvent.type(box, "Northwind Labs");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved).toEqual([{ name: "Northwind Labs" }]));
    expect(await screen.findByText(/Runs on 2 machines/)).toBeInTheDocument();
  });
});

describe("Settings > Instance (Personal)", () => {
  it("names the instance and offers a logo, with nothing about invitations or machines", async () => {
    const saved: unknown[] = [];
    let name = "Organization";
    const view = () => ({ name, logoUrl: null, managed: [], titleBarColour: "default" });
    renderPage(<InstanceSection />, {
      tools: {
        "settings.get": view,
        "settings.set": (input) => {
          saved.push(input);
          name = (input as { name: string }).name;
          return view();
        },
      },
    });
    const box = await screen.findByLabelText("Instance name");
    // Unnamed: the server's stand-in "Organization" isn't shown as if someone chose it.
    expect(box).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByTestId("logo-preview")).toHaveTextContent("T");
    await userEvent.type(box, "Sam's Studio");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saved).toEqual([{ name: "Sam's Studio" }]));
    expect(screen.getByRole("button", { name: "Upload" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Invitations|invitation pages|Runs on/);
  });
});

describe("Settings > Organization > Port forwarding", () => {
  it("lets an admin turn sharing forwards on the local network off", async () => {
    const saved: unknown[] = [];
    let lanSharing = true;
    renderPage(<OrganizationSection />, {
      tools: {
        "settings.get": () => ({ name: "Northwind Studio", logoUrl: null, managed: [], lanSharing }),
        "settings.set": (input) => {
          saved.push(input);
          lanSharing = (input as { lanSharing: boolean }).lanSharing;
          return { name: "Northwind Studio", logoUrl: null, managed: [], lanSharing };
        },
        "resources.get": () => ({ nodes: [{}] }),
      },
    });
    const toggle = await screen.findByRole("switch", { name: "Allow sharing on the local network" });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(saved).toEqual([{ lanSharing: false }]));
    await waitFor(() => expect(toggle).not.toBeChecked());
  });
});
