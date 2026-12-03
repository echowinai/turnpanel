import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "@turnpanel/api";
import { WORDS } from "./wordlist.js";

/**
 * Recovery keys (backups.md section 3): 32 random bytes written as 24 words of the BIP-39 English list, 11 bits a
 * word, the last 8 bits a checksum (the first byte of the bytes' SHA-256), so a mistyped word is caught before
 * restic is asked. The words, lower case and joined by single spaces, are the restic password of the repository's
 * second key slot, so plain restic opens the repository with them too.
 */

export const RECOVERY_WORDS = 24;

/** A new recovery key's words. */
export function newRecoveryKey(): string {
  return encodeRecoveryKey(randomBytes(32));
}

export function encodeRecoveryKey(entropy: Buffer): string {
  if (entropy.length !== 32) throw new Error("A recovery key is 32 bytes.");
  const check = createHash("sha256").update(entropy).digest()[0] as number;
  let bits = "";
  for (const byte of entropy) bits += byte.toString(2).padStart(8, "0");
  bits += check.toString(2).padStart(8, "0");
  const words: string[] = [];
  for (let i = 0; i < RECOVERY_WORDS; i++)
    words.push(WORDS[Number.parseInt(bits.slice(i * 11, i * 11 + 11), 2)] as string);
  return words.join(" ");
}

const BY_WORD = new Map(WORDS.map((w, i) => [w, i]));
// Every word is told apart by its first four letters, so "abando" or "aban" names "abandon".
const BY_PREFIX = new Map(WORDS.map((w, i) => [w.slice(0, 4), i]));

/**
 * Reads what a person typed or pasted (any case, any spacing, words shortened to their first four letters) back to
 * the canonical words, checking the checksum. `invalid_input` names the first word that isn't in the list, or says
 * that one is wrong somewhere.
 */
export function normalizeRecoveryKey(text: string): string {
  const typed = text
    .toLowerCase()
    .split(/[\s,.;:-]+/)
    .filter(Boolean);
  if (typed.length !== RECOVERY_WORDS) {
    throw new ApiError(
      "invalid_input",
      `A recovery key is ${RECOVERY_WORDS} words; this has ${typed.length}.`,
      { reason: "recovery_key_length" },
    );
  }
  let bits = "";
  typed.forEach((w, i) => {
    const index = BY_WORD.get(w) ?? (w.length >= 4 ? BY_PREFIX.get(w.slice(0, 4)) : undefined);
    if (index === undefined) {
      throw new ApiError("invalid_input", `Word ${i + 1} ("${w}") isn't a recovery key word.`, {
        reason: "recovery_key_word",
        word: i + 1,
      });
    }
    bits += index.toString(2).padStart(11, "0");
  });
  const entropy = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) entropy[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const check = Number.parseInt(bits.slice(256, 264), 2);
  if ((createHash("sha256").update(entropy).digest()[0] as number) !== check) {
    throw new ApiError(
      "invalid_input",
      "One of the words is wrong: the recovery key doesn't add up. Check each word against the one you saved.",
      { reason: "recovery_key_checksum" },
    );
  }
  return encodeRecoveryKey(entropy);
}

/** Whether a secret someone gave looks like a recovery key rather than a repository password. */
export function looksLikeRecoveryKey(text: string): boolean {
  return text.trim().split(/\s+/).length === RECOVERY_WORDS;
}

/** The text file "Download recovery key" saves (the UI builds the same from the words). */
export function recoveryKeyFile(o: {
  words: string;
  targetName: string;
  repository: string;
  at: string;
}): string {
  return [
    "TurnPanel backup recovery key",
    "",
    `Backups to: ${o.targetName}`,
    `Repository: ${o.repository}`,
    `Made: ${o.at}`,
    "",
    o.words,
    "",
    "Keep this somewhere safe and away from the computer it protects. With it, a new computer can open these",
    "backups, and so can plain restic (restic -r <repository> snapshots, giving these words as the password).",
    "",
  ].join("\n");
}
