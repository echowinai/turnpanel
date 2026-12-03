import { MIN_PASSWORD_LENGTH } from "@turnpanel/api";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useApi } from "../api/hooks";
import { AuthForm } from "./AuthPage";

/** Where a password link leads (identity.md section 5): the token in the address is the credential. */
export function PasswordLink() {
  const api = useApi();
  const [params] = useSearchParams();
  const token = params.get("token");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  if (done)
    return (
      <AuthForm
        title="Your password is set"
        intro="You're signed in. Use the new password next time."
        fields={[]}
        submitLabel="Open TurnPanel"
        pendingLabel="Open TurnPanel"
        pending={false}
        error={null}
        // A fresh page, so everything starts with the new session.
        onSubmit={() => window.location.assign("/")}
        footer={null}
      />
    );
  return (
    <AuthForm
      title="Set your password"
      intro={
        token
          ? "Choose a password for your TurnPanel account. This link works once."
          : "This link is missing its token. Ask an admin for a new one."
      }
      fields={
        token
          ? [
              {
                name: "password",
                label: `New password (at least ${MIN_PASSWORD_LENGTH} characters)`,
                type: "password",
                autoComplete: "new-password",
                minLength: MIN_PASSWORD_LENGTH,
              },
            ]
          : []
      }
      submitLabel="Set password"
      pendingLabel="Saving"
      pending={pending}
      error={error}
      onSubmit={(v) => {
        if (!token) return;
        setPending(true);
        setError(null);
        api
          .postJson("/api/v1/password-link", { token, password: v.password })
          .then(() => setDone(true))
          .catch((e: unknown) =>
            setError(e instanceof Error ? e.message : "The password wasn't saved. Try again."),
          )
          .finally(() => setPending(false));
      }}
      footer={
        <Link to="/sign-in" className="font-medium text-rail-active underline">
          Back to sign in
        </Link>
      }
    />
  );
}
