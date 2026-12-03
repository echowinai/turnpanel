import { Link } from "react-router";
import { Group, Outcome, SettingRow, SettingsList, Switch } from "../design/kit";
import { ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";

/** The emailed code after a password (identity.md section 3.2): on by default, and only asked for while email works. */
function EmailCodeGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const locked = managedBy(settings, ["email_second_factor"]).length > 0;
  const off = settings.emailSecondFactorUnavailable;
  return (
    <Group title="Emailed code">
      <ManagedNote settings={settings} keys={["email_second_factor"]} />
      <SettingsList label="Emailed code">
        <SettingRow
          label="Ask for an emailed code after the password"
          hint={
            off ? (
              <>
                {off} Until it can, nobody is asked for a code.{" "}
                <Link to="/settings/email" className="font-medium text-splash-ink underline">
                  Set up email
                </Link>
              </>
            ) : (
              "A 6-digit code goes to the person's email each time they sign in with a password, and confirms the email of people who join. Passkeys and Sign in with TurnPanel don't ask for it."
            )
          }
        >
          <Switch
            label="Ask for an emailed code after the password"
            checked={settings.emailSecondFactor && !off}
            disabled={Boolean(off) || locked || save.isPending}
            onCheckedChange={(emailSecondFactor) => save.mutate({ emailSecondFactor })}
          />
        </SettingRow>
      </SettingsList>
      <Outcome error={save.error} />
    </Group>
  );
}

function SignInGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const locked = managedBy(settings, ["sign_in_with_turnpanel"]).length > 0;
  return (
    <Group title="Sign in with TurnPanel">
      <ManagedNote settings={settings} keys={["sign_in_with_turnpanel"]} />
      <SettingsList label="Sign in with TurnPanel">
        <SettingRow
          label="Let people sign in with TurnPanel"
          hint="For people who link their TurnPanel account from their profile. Needs a connected account, and is off in air-gapped mode."
        >
          <Switch
            label="Sign in with TurnPanel"
            checked={settings.signInWithTurnpanel}
            disabled={locked || save.isPending}
            onCheckedChange={(signInWithTurnpanel) => save.mutate({ signInWithTurnpanel })}
          />
        </SettingRow>
      </SettingsList>
      <Outcome error={save.error} />
    </Group>
  );
}

/** Settings > Signing in. */
export function SigningInSection() {
  return (
    <WithSettings label="sign-in settings">
      {(s) => (
        <>
          <EmailCodeGroup settings={s} />
          <SignInGroup settings={s} />
        </>
      )}
    </WithSettings>
  );
}
