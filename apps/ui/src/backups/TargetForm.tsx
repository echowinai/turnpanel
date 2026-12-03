import { CheckCircleIcon, XCircleIcon } from "@heroicons/react/20/solid";
import { ArrowDownTrayIcon, ClipboardDocumentIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, field } from "../design/button";
import { copyText } from "../design/clipboard";
import { formatDate } from "../design/format";
import { Callout, Check, FormDialog, Labeled, Outcome } from "../design/kit";
import { refreshBackups, useBackupsMutation } from "./api";
import type { BackupTarget, TargetCheck, TargetCheckErrorDetails } from "./types";

const STEP_LABEL: Record<TargetCheck["step"], string> = {
  list: "Reach the bucket",
  write: "Write a test file",
  repository: "Set up encrypted backups",
};

/** What the connection check found, one line per step, in words with a mark beside each. */
export function CheckList({ checks }: { checks: readonly TargetCheck[] }) {
  if (checks.length === 0) return null;
  return (
    <ul aria-label="Connection check" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
      {checks.map((c) => (
        <li key={c.step} className="flex items-start gap-2 text-ui">
          {c.ok ? (
            <CheckCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent-deep" />
          ) : (
            <XCircleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-error-ink" />
          )}
          <span className="flex min-w-0 flex-col">
            <span className="font-medium text-ink">
              {STEP_LABEL[c.step]}
              <span className="sr-only">{c.ok ? ": done" : ": failed"}</span>
            </span>
            <span className="text-micro text-ink-muted [overflow-wrap:anywhere]">{c.message}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

interface Draft {
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}

const draftOf = (t?: BackupTarget): Draft => ({
  name: t?.name ?? "",
  endpoint: t?.endpoint ?? "",
  region: t?.region ?? "",
  bucket: t?.bucket ?? "",
  prefix: t?.prefix ?? "",
  pathStyle: t?.pathStyle ?? false,
  accessKeyId: t?.accessKeyId ?? "",
  secretAccessKey: "",
});

/** The fields of a target: where the bucket is, and the keys that reach it. Shared by add, edit and setup's restore. */
export function TargetFields({
  draft,
  onChange,
  editing = false,
  withName = true,
}: {
  draft: Omit<Draft, "name"> & { name?: string };
  onChange: (patch: Partial<Draft>) => void;
  editing?: boolean;
  withName?: boolean;
}) {
  return (
    <div className="flex flex-col gap-4">
      {withName ? (
        <Labeled label="Name" hint="How this place shows in TurnPanel.">
          <input
            className={field}
            required
            maxLength={80}
            placeholder="Studio R2"
            value={draft.name ?? ""}
            onChange={(e) => onChange({ name: e.target.value })}
          />
        </Labeled>
      ) : null}
      <Labeled
        label="Endpoint"
        hint="The S3 address of the store: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and others."
      >
        <input
          className={`${field} font-mono`}
          required
          type="url"
          spellCheck={false}
          placeholder="https://s3.example.com"
          value={draft.endpoint}
          onChange={(e) => onChange({ endpoint: e.target.value })}
        />
      </Labeled>
      <div className="grid gap-4 sm:grid-cols-2">
        <Labeled label="Bucket" hint={editing ? "The backups are there, so it stays." : undefined}>
          <input
            className={`${field} font-mono`}
            required
            readOnly={editing}
            spellCheck={false}
            value={draft.bucket}
            onChange={(e) => onChange({ bucket: e.target.value })}
          />
        </Labeled>
        <Labeled label="Region" hint="Optional. Some stores need one.">
          <input
            className={`${field} font-mono`}
            spellCheck={false}
            placeholder="auto"
            value={draft.region}
            onChange={(e) => onChange({ region: e.target.value })}
          />
        </Labeled>
      </div>
      <Labeled
        label="Folder in the bucket"
        hint={
          editing
            ? "The backups are there, so it stays. To use another, add a new place."
            : "Optional. Backups go under this prefix."
        }
      >
        <input
          className={`${field} font-mono`}
          readOnly={editing}
          spellCheck={false}
          placeholder="turnpanel"
          value={draft.prefix}
          onChange={(e) => onChange({ prefix: e.target.value })}
        />
      </Labeled>
      <Check
        label="Use path-style addresses"
        hint="MinIO and some other stores need this."
        checked={draft.pathStyle}
        onCheckedChange={(pathStyle) => onChange({ pathStyle })}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Labeled label="Access key ID">
          <input
            className={`${field} font-mono`}
            required
            spellCheck={false}
            autoComplete="off"
            value={draft.accessKeyId}
            onChange={(e) => onChange({ accessKeyId: e.target.value })}
          />
        </Labeled>
        <Labeled
          label="Secret access key"
          hint={
            editing
              ? "Leave empty to keep the one saved."
              : "Kept as an organization secret, never shown again."
          }
        >
          <input
            className={`${field} font-mono`}
            required={!editing}
            type="password"
            autoComplete="new-password"
            value={draft.secretAccessKey}
            onChange={(e) => onChange({ secretAccessKey: e.target.value })}
          />
        </Labeled>
      </div>
    </div>
  );
}

const trimmed = (s: string) => (s.trim() ? s.trim() : undefined);

/** Saves the recovery key as a text file, in the browser. */
export function downloadRecoveryKey(words: string, about: { name: string; where: string }): void {
  const text = [
    `TurnPanel recovery key for ${about.name}`,
    `Where: ${about.where}`,
    `Made: ${formatDate(new Date().toISOString())}`,
    "",
    words,
    "",
    "These 24 words open the backups at that place, with TurnPanel or with restic itself.",
    "Keep them somewhere safe that isn't the machine being backed up.",
    "",
  ].join("\n");
  try {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `turnpanel-recovery-key-${about.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "backups"}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // A browser that can't make the file still shows the words to copy or write down.
  }
}

/**
 * The recovery key step (section 3): the 24 words shown once, Download recovery key, and "I've saved it" before the
 * dialog can close. It is the same for a new target and for a replaced key.
 */
export function RecoveryKeyStep({
  words,
  about,
  onDone,
  replaced = false,
}: {
  words: string;
  about: { name: string; where: string };
  onDone: () => void;
  replaced?: boolean;
}) {
  const [saved, setSaved] = useState(false);
  const list = words.trim().split(/\s+/);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-body text-ink-muted">
        These 24 words open your backups if this machine is lost. TurnPanel shows them only now.
        {replaced ? " The old recovery key no longer works." : ""}
      </p>
      <ol
        aria-label="Recovery key"
        className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md bg-well px-4 py-3 font-mono text-ui sm:grid-cols-3"
      >
        {list.map((w, i) => (
          <li key={`${i}-${w}`} className="flex gap-2">
            <span aria-hidden="true" className="w-6 shrink-0 text-right text-ink-subtle">
              {i + 1}
            </span>
            <span className="text-ink">{w}</span>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => downloadRecoveryKey(words, about)}>
          <ArrowDownTrayIcon aria-hidden="true" className="size-4" />
          Download recovery key
        </Button>
        <Button variant="ghost" onClick={() => void copyText(words, "Recovery key")}>
          <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
          Copy
        </Button>
      </div>
      <Check
        label="I've saved it"
        hint="Somewhere safe that isn't this machine. Without it, a new machine can't open these backups."
        checked={saved}
        onCheckedChange={setSaved}
      />
      <div className="flex justify-end">
        <Button variant="primary" disabled={!saved} onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

const whereOf = (t: Pick<BackupTarget, "endpoint" | "bucket" | "prefix">) =>
  `${t.endpoint.replace(/\/+$/, "")}/${t.bucket}${t.prefix ? `/${t.prefix}` : ""}`;

/**
 * "Add a place to back up to" and Edit (section 3): the form, then the connection check's result, then for a new
 * target the recovery key. A bucket that already holds a TurnPanel backup asks for its password or recovery key, so a
 * new machine can join it.
 */
export function TargetDialog({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Editing this one; absent to add. */
  target?: BackupTarget;
}) {
  // The recovery key step can't be closed until the person has said they saved it.
  const [keyShown, setKeyShown] = useState(false);
  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        if (!o && keyShown) return;
        onOpenChange(o);
        if (!o) setKeyShown(false);
      }}
      onEscapeKeyDown={(e) => keyShown && e.preventDefault()}
      title={
        keyShown ? "Save your recovery key" : target ? `Edit ${target.name}` : "Add a place to back up to"
      }
      wide
    >
      {open ? (
        <TargetForm
          target={target}
          onKeyShown={() => setKeyShown(true)}
          onDone={() => {
            setKeyShown(false);
            onOpenChange(false);
          }}
        />
      ) : null}
    </FormDialog>
  );
}

function TargetForm({
  target,
  onKeyShown,
  onDone,
}: {
  target: BackupTarget | undefined;
  onKeyShown: () => void;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => draftOf(target));
  const [existing, setExisting] = useState("");
  const [result, setResult] = useState<{
    target: BackupTarget;
    key: string | null;
    checks: TargetCheck[];
  } | null>(null);
  const add = useBackupsMutation("backups.targets.add", {
    onSuccess: (r) => {
      refreshBackups(client);
      setResult({ target: r.target, key: r.recoveryKey, checks: r.checks });
      if (r.recoveryKey) onKeyShown();
    },
  });
  const update = useBackupsMutation("backups.targets.update", {
    onSuccess: () => {
      refreshBackups(client);
      onDone();
    },
  });
  const write = target ? update : add;
  const details = (write.error?.details ?? {}) as TargetCheckErrorDetails;
  const needsPassword = details.reason === "repository_exists" || details.reason === "wrong_password";

  if (result?.key) {
    return (
      <RecoveryKeyStep
        words={result.key}
        about={{ name: result.target.name, where: whereOf(result.target) }}
        onDone={onDone}
      />
    );
  }
  if (result) {
    return (
      <div className="flex flex-col gap-4">
        <CheckList checks={result.checks} />
        <p className="text-body text-ink-muted">
          {result.target.name} is added, using the backups already in that bucket. Its restore points appear
          once TurnPanel has read them.
        </p>
        <div className="flex justify-end">
          <Button variant="primary" onClick={onDone}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const fields = {
          name: draft.name.trim(),
          endpoint: draft.endpoint.trim(),
          bucket: draft.bucket.trim(),
          pathStyle: draft.pathStyle,
          accessKeyId: draft.accessKeyId.trim(),
          ...(trimmed(draft.region) ? { region: trimmed(draft.region) } : {}),
          ...(trimmed(draft.prefix) ? { prefix: trimmed(draft.prefix) } : {}),
        };
        if (target) {
          // The bucket and prefix stay (backups.targets.update doesn't take them): the repository is there.
          const { bucket: _bucket, prefix: _prefix, ...changeable } = fields;
          update.mutate({
            targetId: target.id,
            ...changeable,
            ...(draft.secretAccessKey ? { secretAccessKey: draft.secretAccessKey } : {}),
          });
        } else {
          add.mutate({
            ...fields,
            secretAccessKey: draft.secretAccessKey,
            ...(needsPassword && existing.trim() ? { existingPassword: existing.trim() } : {}),
          });
        }
      }}
    >
      <TargetFields
        draft={draft}
        onChange={(p) => setDraft((d) => ({ ...d, ...p }))}
        editing={Boolean(target)}
      />
      {details.checks ? <CheckList checks={details.checks} /> : null}
      {needsPassword ? (
        <Callout tone="info" title="This place already holds TurnPanel backups">
          <div className="flex flex-col gap-3">
            <p>
              To use them from this machine, enter their recovery key or repository password. Nothing in the
              bucket is changed.
            </p>
            <Labeled label="Recovery key or password">
              <input
                className={`${field} font-mono`}
                type="password"
                autoComplete="off"
                value={existing}
                onChange={(e) => setExisting(e.target.value)}
              />
            </Labeled>
          </div>
        </Callout>
      ) : null}
      <Outcome error={needsPassword && !existing ? null : write.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={write.isPending || (needsPassword && !existing.trim())}
        >
          {write.isPending
            ? "Checking the connection"
            : target
              ? "Save changes"
              : needsPassword
                ? "Use these backups"
                : "Check and add"}
        </Button>
      </div>
    </form>
  );
}
