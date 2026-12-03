import { describe, expect, it } from "vitest";
import { credentialEmail, emailOf } from "./identity.js";

const bytes = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: unknown) => `${b64({ alg: "RS256" })}.${b64(claims)}.c2lnbmF0dXJl`;

describe("the account a kept sign-in names", () => {
  it("reads the email claim of Codex's id_token", () => {
    const auth = {
      OPENAI_API_KEY: null,
      tokens: {
        id_token: jwt({
          email: "sam@example.org",
          "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
        }),
        access_token: jwt({ sub: "user-1" }),
        refresh_token: "rt_fictional",
        account_id: "acct_1",
      },
      last_refresh: "2026-11-01T10:00:00Z",
    };
    expect(credentialEmail(bytes(auth))).toBe("sam@example.org");
  });

  it("reads the id_token_email Antigravity keeps beside its token", () => {
    const token = {
      token: { access_token: "ya29.example-0123456789", refresh_token: "1//example-0123456789" },
      auth_method: "consumer",
      id_token_email: "sam@example.org",
    };
    expect(credentialEmail(bytes(token))).toBe("sam@example.org");
  });

  it("prefers an email field the file states over a token beside it, wherever it nests them", () => {
    expect(
      credentialEmail(
        bytes({ user: { idToken: jwt({ email: "x@example.com" }), email: "lee@example.com" } }),
      ),
    ).toBe("lee@example.com");
    expect(credentialEmail(bytes({ account: { profile: { emailAddress: "kim@example.net" } } }))).toBe(
      "kim@example.net",
    );
  });

  it("finds nothing in a bare token, an unreadable file or one that names no address", () => {
    expect(credentialEmail(bytes("sk-ant-oat01-fictional"))).toBeNull();
    expect(credentialEmail(new Uint8Array())).toBeNull();
    expect(credentialEmail(bytes({ accessToken: jwt({ email: "hidden@example.org" }) }))).toBeNull();
    expect(credentialEmail(bytes({ id_token: "not.a.jwt" }))).toBeNull();
    expect(credentialEmail(bytes({ email: "nobody" }))).toBeNull();
    expect(credentialEmail(bytes([{ email: "in@array.example" }]))).toBeNull();
  });

  it("only passes plausible addresses", () => {
    expect(emailOf(" sam@example.org ")).toBe("sam@example.org");
    expect(emailOf("Logged in using ChatGPT")).toBeNull();
    expect(emailOf(`${"a".repeat(250)}@example.org`)).toBeNull();
    expect(emailOf(42)).toBeNull();
  });
});
