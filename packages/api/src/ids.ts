import { ulid } from "ulid";
import { z } from "zod";

/** Every id is a prefixed ULID (docs/specs/README.md, "Identifiers"). */
export const ID_PREFIXES = {
  workspace: "wsp",
  node: "node",
  space: "spc",
  job: "job",
  event: "evt",
  person: "usr",
  key: "key",
  secret: "sec",
  app: "app",
  automation: "aut",
  service: "svc",
  model: "mdl",
  provider: "prv",
  snapshot: "snp",
  request: "apr",
  audit: "aud",
  run: "run",
  message: "msg",
  turn: "trn",
  invitation: "inv",
  notification: "ntf",
  integration: "int",
  blob: "blb",
  folder: "fld",
  migration: "mig",
  pushSubscription: "psh",
  skill: "skl",
  revision: "rev",
  surface: "srf",
  report: "rpt",
  voiceSession: "vsn",
  account: "acc",
  backupTarget: "bkt",
  backupRun: "bkr",
  restorePoint: "rsp",
  restore: "rst",
  move: "mov",
  outcome: "out",
  outcomeCycle: "cyc",
  outcomeMeasurement: "msr",
  inboxTask: "tsk",
  selfWake: "wak",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdKind];

export function newId(kind: IdKind): string {
  return `${ID_PREFIXES[kind]}_${ulid().toLowerCase()}`;
}

const ULID_BODY = "[0-9a-hjkmnp-tv-z]{26}";

export function isId(kind: IdKind, value: string): boolean {
  return new RegExp(`^${ID_PREFIXES[kind]}_${ULID_BODY}$`).test(value);
}

/** A zod schema for an id of one kind. */
export function idOf(kind: IdKind) {
  return z.string().refine((v) => isId(kind, v), { message: `Expected a ${ID_PREFIXES[kind]}_ id` });
}
