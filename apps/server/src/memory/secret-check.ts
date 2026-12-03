import { ApiError } from "@turnpanel/api";

export interface SecretValue {
  name: string;
  value: string;
}

/** Callback returning the space's current secret values. Never logged, never put in an error. */
export type SecretValues = () => readonly SecretValue[];

// Shorter values would match inside ordinary words (same floor as the redactor).
const MIN_SECRET_LENGTH = 6;

const KEY_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "an API key starting with sk-", re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "a GitHub token starting with ghp_", re: /\bghp_[A-Za-z0-9]{20,}/ },
  { name: "an AWS access key id starting with AKIA", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "a private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

/** The name of what matched, or undefined when the text is clean. The matched text is never returned. */
export function findSecret(text: string, values: readonly SecretValue[] = []): string | undefined {
  for (const { name, re } of KEY_PATTERNS) if (re.test(text)) return name;
  for (const s of values) {
    if (s.value.length >= MIN_SECRET_LENGTH && text.includes(s.value)) {
      return `the value of the space secret ${s.name}`;
    }
  }
  return undefined;
}

/** Throws a plain error that names the pattern and where it was found. */
export function refuseSecrets(text: string, where: string, values: SecretValues | undefined): void {
  const found = findSecret(text, values?.() ?? []);
  if (found) {
    throw new ApiError(
      "invalid_input",
      `${where} was not saved because it contains ${found}. Remove it, keep the secret in the space's secrets and refer to it by name.`,
      { pattern: found },
    );
  }
}
