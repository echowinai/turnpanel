import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { AuthForm } from "./AuthPage";

/** `next` when it is a page on this site, else `/`: `//other.example` and `/\other.example` lead to another site. */
function sameSite(next: string | null): string {
  if (!next?.startsWith("/")) return "/";
  try {
    const url = new URL(next, window.location.origin);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : "/";
  } catch {
    return "/";
  }
}

/**
 * Where a sign-in link leads (identity.md section 6): `turnpanel setup` or `turnpanel signin-link` printed it on the
 * server, and the token in the address is the credential. It signs in only on a click, so a link preview that opens
 * the page doesn't use the link up.
 */
export function SignInLink() {
  const api = useApi();
  const [params] = useSearchParams();
  const token = params.get("token");
  // `turnpanel setup` sends the new owner on to the rest of onboarding. Only a path on this site is followed.
  const next = sameSite(params.get("next"));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthForm
      title="Sign in to TurnPanel"
      intro={
        token
          ? "This link signs you in once, from any computer. It expires an hour after it was made."
          : "This link is missing its token. Run `turnpanel signin-link <email>` on the server for a new one."
      }
      fields={[]}
      submitLabel="Sign in"
      pendingLabel="Signing in"
      pending={pending}
      error={error}
      onSubmit={() => {
        if (!token) return;
        setPending(true);
        setError(null);
        api
          .postJson("/api/v1/sign-in-link", { token })
          // A fresh page, so everything starts with the new session; onboarding carries on from there.
          .then(() => window.location.assign(next))
          .catch((e: unknown) => {
            setError(e instanceof Error ? e.message : "That didn't sign you in. Try again.");
            setPending(false);
          });
      }}
      footer={
        <Link to="/sign-in" className="font-medium text-rail-active underline">
          Sign in another way
        </Link>
      }
    />
  );
}
