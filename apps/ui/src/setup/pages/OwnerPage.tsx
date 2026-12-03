import { useQueryClient } from "@tanstack/react-query";
import { MIN_PASSWORD_LENGTH } from "@turnpanel/api";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { useApi } from "../../api/hooks";
import { RestoreFromBackupLink } from "../../backups/SetupRestore";
import { Button, field } from "../../design/button";
import { Labeled } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { MoveFromAnotherLink } from "../../move/SetupMove";
import { useSetup } from "../context";

/**
 * The account page. Setup only creates the owner; signing in is the ordinary sign-in right after, so the
 * session follows the same rules and audit as every other one.
 */
export function OwnerPage() {
  const api = useApi();
  const client = useQueryClient();
  const [params] = useSearchParams();
  const { ownerExists, me, advance, back } = useSetup();
  const [length, setLength] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (ownerExists && me) {
    return (
      <>
        <StepHeading title="Your account" />
        <Rise>
          <OutcomeBlock tone="success" title={`Signed in as ${me.name}`}>
            {me.email}
          </OutcomeBlock>
        </Rise>
        <StepFooter
          onBack={() => back("owner")}
          primary={
            <Button variant="primary" onClick={() => advance("owner", "done")}>
              Continue
            </Button>
          }
        />
      </>
    );
  }

  const submit = (form: HTMLFormElement) => {
    const data = new FormData(form);
    const email = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");
    setPending(true);
    setError(null);
    api
      .postJson("/api/v1/setup", {
        name: String(data.get("name") ?? ""),
        email,
        password,
        organization: String(data.get("organization") ?? "").trim(),
        ...(params.get("token") ? { setupToken: params.get("token") } : {}),
      })
      .then(async () => {
        await client.invalidateQueries({ queryKey: ["session"], refetchType: "all" });
        await client.invalidateQueries({ queryKey: ["setup-status"] });
        advance("owner", "done");
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "Setup didn't finish. Try again."),
      )
      .finally(() => setPending(false));
  };

  return (
    <>
      <StepHeading title="Create the admin account" intro="You'll be the organization owner." />
      <Rise>
        <form
          id="owner-form"
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit(e.currentTarget);
          }}
        >
          <Labeled
            label="Organization name"
            hint="Invitations say Join and this name. You can change it later in Settings."
          >
            <input
              name="organization"
              className={field}
              required
              maxLength={80}
              autoComplete="organization"
              placeholder="Northwind Studio"
            />
          </Labeled>
          <Labeled label="Your name">
            <input name="name" className={field} required autoComplete="name" />
          </Labeled>
          <Labeled label="Email">
            <input name="email" type="email" className={field} required autoComplete="username" />
          </Labeled>
          <Labeled
            label="Password"
            hint={`At least ${MIN_PASSWORD_LENGTH} characters (${Math.min(length, MIN_PASSWORD_LENGTH)} of ${MIN_PASSWORD_LENGTH}). Passkeys need HTTPS, so add one later.`}
          >
            <input
              name="password"
              type="password"
              className={field}
              required
              minLength={MIN_PASSWORD_LENGTH}
              autoComplete="new-password"
              onChange={(e) => setLength(e.target.value.length)}
            />
          </Labeled>
          {/* Reserved line: an error appears without moving the button. */}
          <p role="alert" className="min-h-10 text-ui text-error-ink">
            {error}
          </p>
        </form>
      </Rise>
      <RestoreFromBackupLink />
      <MoveFromAnotherLink />
      <StepFooter
        onBack={() => back("owner")}
        primary={
          <Button type="submit" form="owner-form" variant="primary" disabled={pending}>
            {pending ? "Creating your account" : "Create account and sign in"}
          </Button>
        }
      />
    </>
  );
}
