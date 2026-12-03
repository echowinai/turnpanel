import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderPage } from "../testing/harness";
import { CLASSIC_TOKEN_URL, GithubAccountCard } from "./GithubAccountCard";

const signedOut = { signedIn: false, login: null, name: null, signedInAt: null, unavailable: null };
const signedIn = {
  signedIn: true,
  scopes: null,
  expiresAt: null,
  availableInJob: true,
  warnings: [],
  login: "sam-example",
  name: "Sam Example",
  signedInAt: "2026-10-31T09:00:00Z",
  unavailable: null,
};

const show = (
  account: () => unknown,
  o: { self?: boolean; tools?: Record<string, (input: unknown) => unknown> } = {},
) =>
  renderPage(<GithubAccountCard personId="usr_p" self={o.self ?? true} />, {
    route: "/people/:personId",
    path: "/people/usr_p",
    tools: { "github.account": account, ...o.tools },
  });

describe("the GitHub card", () => {
  it("says how to make a token, takes it, and says as whom", async () => {
    let state: Record<string, unknown> = signedOut;
    const calls: unknown[] = [];
    show(() => state, {
      tools: {
        "github.useToken": (i) => {
          calls.push(i);
          state = signedIn;
          return { login: "sam-example" };
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to GitHub" }));
    expect(screen.getByRole("link", { name: /Open GitHub/ })).toHaveAttribute("href", CLASSIC_TOKEN_URL);
    expect(CLASSIC_TOKEN_URL).toContain("scopes=repo,read:org,gist,workflow");
    expect(screen.getByText("Make a token on GitHub")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "fine-grained tokens" })).toHaveAttribute(
      "href",
      "https://github.com/settings/personal-access-tokens/new",
    );
    await user.type(screen.getByLabelText("Personal access token"), "ghp_exampleTokenThatIsLong0000");
    await user.click(screen.getByRole("button", { name: "Save token" }));
    expect(await screen.findByText("You're signed in")).toBeInTheDocument();
    expect(calls).toEqual([{ token: "ghp_exampleTokenThatIsLong0000" }]);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Signed in as sam-example")).toBeInTheDocument();
  });

  it("shows GitHub's refusal of a token", async () => {
    show(() => signedOut, {
      tools: {
        "github.useToken": () => {
          throw Object.assign(new Error("GitHub didn't accept that token."), { code: "invalid_input" });
        },
      },
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Sign in to GitHub" }));
    await user.type(screen.getByLabelText("Personal access token"), "ghp_exampleTokenThatIsLong0000");
    await user.click(screen.getByRole("button", { name: "Save token" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("didn't accept that token");
  });

  it("shows an admin only that someone is signed in, with Remove", async () => {
    const calls: unknown[] = [];
    show(() => ({ ...signedIn, login: null, name: null }), {
      self: false,
      tools: {
        "github.signOut": (i) => {
          calls.push(i);
          return { signedOut: true };
        },
      },
    });
    expect(await screen.findByText("Signed in")).toBeInTheDocument();
    expect(screen.queryByText(/sam-example/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove GitHub sign-in" }));
    await waitFor(() => expect(calls).toEqual([{ personId: "usr_p" }]));
  });

  it("says GitHub can't be reached while air-gapped, and offers no sign-in", async () => {
    show(() => ({ ...signedOut, unavailable: "GitHub can't be reached while TurnPanel is air-gapped." }));
    expect(await screen.findByText(/air-gapped/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in to GitHub" })).toBeNull();
  });
});

it("shows reported token scopes, expiry and actionable warnings", async () => {
  show(() => ({
    ...signedIn,
    scopes: ["read:org"],
    expiresAt: "2027-01-01",
    warnings: ["Token is missing repo; operations requiring it may fail."],
  }));
  expect(await screen.findByText(/Scopes: read:org/)).toBeInTheDocument();
  expect(screen.getByText(/Token is missing repo/)).toBeInTheDocument();
  expect(screen.getByText(/Expires: 2027-01-01/)).toBeInTheDocument();
});
