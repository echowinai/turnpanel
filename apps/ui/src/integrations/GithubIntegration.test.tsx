import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { GithubSignInDialog } from "../people/GithubAccountCard";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";
import { GithubIntegration } from "./GithubIntegration";

const accounts = [
  {
    id: "account_work",
    name: "Work",
    login: "sam-work",
    host: "github.com",
    avatarUrl: null,
    method: "token",
    scopes: ["repo", "workflow"],
    expiresAt: null,
    active: true,
  },
  {
    id: "account_personal",
    name: null,
    login: "sam-personal",
    host: "github.com",
    avatarUrl: null,
    method: "device",
    scopes: ["repo"],
    expiresAt: null,
    active: false,
  },
];
const pending = {
  id: "req_example",
  userCode: "ABCD-EFGH",
  verificationUri: "https://github.com/login/device",
  expiresAt: "2099-01-01T00:00:00Z",
  interval: 5,
  status: "pending",
  message: null,
  login: null,
};

it("lists token and device accounts, selects per space, and reconnects in place without switching the default", async () => {
  let selection = { accountId: null as string | null, shared: false };
  const calls: unknown[] = [];
  renderPage(<GithubIntegration />, {
    tools: {
      "github.accounts": () => ({ items: accounts, host: "github.com", deviceAvailable: true }),
      "github.selection.get": () => selection,
      "github.selection.set": (input) => {
        selection = input as typeof selection;
        calls.push(input);
        return selection;
      },
      "github.connect": (input) => {
        calls.push(input);
        return pending;
      },
      "github.connectStatus": () => pending,
      "github.cancelConnect": () => ({ ok: true }),
    },
  });
  expect(screen.queryByText(/requires GitHub CLI/)).toBeNull();
  expect(await screen.findByText(/sam-work · github.com · Token/)).toBeInTheDocument();
  expect(await screen.findByText(/sam-personal · github.com · Device sign-in/)).toBeInTheDocument();
  const user = userEvent.setup();
  await user.selectOptions(
    screen.getByRole("combobox", { name: "GitHub account for this space" }),
    "account_personal",
  );
  await waitFor(() => expect(calls).toContainEqual({ accountId: "account_personal", shared: false }));
  const reconnect = screen.getAllByRole("button", { name: "Reconnect" })[1];
  if (!reconnect) throw Error("Missing second account");
  await user.click(reconnect);
  expect(await screen.findByLabelText("GitHub one-time code")).toHaveTextContent("ABCD-EFGH");
  expect(screen.getByRole("link", { name: "Open GitHub" })).toHaveAttribute(
    "href",
    "https://github.com/login/device",
  );
  expect(calls).toContainEqual({ newAccount: false, accountId: "account_personal" });
});

it("shows retry after denial and retains the advanced PAT option", async () => {
  renderPage(<GithubSignInDialog open onOpenChange={() => {}} spaceId="spc_example" />, {
    tools: {
      "github.connect": () => pending,
      "github.connectStatus": () => ({
        ...pending,
        status: "denied",
        message: "GitHub sign-in was declined. You can retry when ready.",
      }),
      "github.cancelConnect": () => ({ ok: true }),
    },
  });
  const user = userEvent.setup();
  expect(await screen.findByRole("alert")).toHaveTextContent("declined");
  expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Use a personal access token instead" }));
  expect(await screen.findByLabelText("Personal access token")).toHaveAttribute("type", "password");
});

it("hides account sharing from non-admin members", async () => {
  renderPage(<GithubIntegration />, {
    me: { id: "usr_sam", role: "member" },
    space: { ...marketing, role: "member" },
    tools: {
      "github.accounts": () => ({ items: accounts, host: "github.com", deviceAvailable: true }),
      "github.selection.get": () => ({ accountId: null, shared: false }),
    },
  });
  await screen.findByRole("combobox", { name: "GitHub account for this space" });
  expect(screen.queryByLabelText("Publish shared GitHub account")).toBeNull();
});

it("redirects the old GitHub settings address to Integrations", async () => {
  const { GithubSettingsRedirect } = await import("../people/GithubAccountCard");
  const rendered = renderPage(<GithubSettingsRedirect />, {
    path: "/settings/github",
    routes: [
      { path: "/settings/github", element: <GithubSettingsRedirect /> },
      { path: "/spaces/spc_example/settings/integrations", element: <p>GitHub integrations destination</p> },
    ],
    tools: { "spaces.list": () => ({ items: [{ id: "spc_example", name: "Example" }] }) },
  });
  expect(await screen.findByText("GitHub integrations destination")).toBeInTheDocument();
  expect(rendered.router.state.location.pathname).toBe("/spaces/spc_example/settings/integrations");
});

it("opens directly in the token form when browser sign-in is unavailable", async () => {
  const rendered = renderPage(
    <GithubSignInDialog open onOpenChange={() => {}} spaceId="spc_example" preferToken />,
  );
  expect(await screen.findByLabelText("Personal access token")).toHaveAttribute("type", "password");
  expect(rendered.callTool.mock.calls.some(([name]) => name === "github.connect")).toBe(false);
});

it("uses the last open space for an old direct settings address, rather than the first listed space", async () => {
  const { personKey } = await import("../shell/persist");
  const { GithubSettingsRedirect } = await import("../people/GithubAccountCard");
  window.localStorage.setItem(personKey("usr_sam", "lastSpace"), JSON.stringify("spc_beta"));
  const rendered = renderPage(<GithubSettingsRedirect />, {
    me: { id: "usr_sam", role: "member" },
    path: "/settings/github",
    routes: [
      { path: "/settings/github", element: <GithubSettingsRedirect /> },
      { path: "/spaces/spc_beta/settings/integrations", element: <p>Space B integrations</p> },
    ],
    tools: { "spaces.list": () => ({ items: [{ id: "spc_alpha" }, { id: "spc_beta" }] }) },
  });
  expect(await screen.findByText("Space B integrations")).toBeInTheDocument();
  expect(rendered.router.state.location.pathname).toBe("/spaces/spc_beta/settings/integrations");
});
