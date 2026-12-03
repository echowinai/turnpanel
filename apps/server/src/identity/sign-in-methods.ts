import { type Settings, SIGN_IN_METHODS, type SignInMethod } from "@turnpanel/config";

/**
 * The `sign_in_methods` setting (identity.md section 3): which ways in the sign-in page offers and the server
 * accepts. Every refusal of a method that isn't listed says `forbidden` in the same words, from here.
 */

type Values = Pick<Settings, "signInMethods">;

const LABEL: Record<SignInMethod, string> = {
  password: "an email and password",
  code: "an emailed code",
  passkey: "a passkey",
  turnpanel: "TurnPanel",
};

/** The methods the organization lists; all of them when the setting is missing. */
export function listedMethods(values: Values): SignInMethod[] {
  const v = values.signInMethods;
  return v && v.length > 0 ? [...v] : [...SIGN_IN_METHODS];
}

export function allowsMethod(values: Values, method: SignInMethod): boolean {
  return listedMethods(values).includes(method);
}

/** Only Sign in with TurnPanel: no owner setup on the web, no passwords, no recovery but sign-in links. */
export function turnpanelOnly(values: Values): boolean {
  const m = listedMethods(values);
  return m.length === 1 && m[0] === "turnpanel";
}

/** Why a method isn't accepted here, in words that say what to use instead. */
export function methodOff(values: Values, method: SignInMethod): string {
  if (turnpanelOnly(values))
    return "This organization signs in only with TurnPanel. Use Continue with TurnPanel on the sign-in page.";
  const others = listedMethods(values).map((m) => LABEL[m]);
  const rest =
    others.length > 1 ? `${others.slice(0, -1).join(", ")} or ${others.at(-1)}` : (others[0] ?? "");
  return `This organization doesn't sign in with ${LABEL[method]}. Sign in with ${rest}.`;
}

/** Refusing a password or a password reset where passwords aren't used. */
export function passwordsOff(values: Values): string | undefined {
  if (allowsMethod(values, "password")) return undefined;
  return turnpanelOnly(values)
    ? "This organization signs in only with TurnPanel, so it has no passwords to set or reset. An admin on the server can run `turnpanel signin-link <email>` for a one-time sign-in link."
    : `This organization doesn't sign in with passwords, so there is none to set or reset. ${methodOff(values, "password")}`;
}
