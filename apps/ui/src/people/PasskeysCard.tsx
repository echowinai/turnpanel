import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useApi, useTool } from "../api/hooks";
import { addPasskey, PASSKEY_ADDRESS_WORDS, passkeysHere, removePasskey } from "../auth/passkeys";
import { Button } from "../design/button";
import { ConfirmDialog } from "../design/kit";

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
    : null;

/**
 * Your passkeys (identity.md section 3). A passkey belongs to the address it was made on, so each row says which, and
 * adding one is only offered on an address that can hold one (a domain name or the tunnel's address over HTTPS).
 */
export function PasskeysCard() {
  const api = useApi();
  const client = useQueryClient();
  const list = useTool("people.passkeys", {});
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: ["tool", "people.passkeys"] });
  const here = passkeysHere();
  const add = useMutation({
    mutationFn: () => addPasskey(api, `Passkey ${(list.data?.items.length ?? 0) + 1}`),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => removePasskey(api, id),
    onSuccess: () => {
      setRemoving(null);
      void refresh();
    },
  });
  const items = list.data?.items ?? [];

  return (
    <section
      aria-labelledby="profile-passkeys"
      className="flex flex-col gap-3 rounded-md bg-well p-4 [&_.bg-well]:!bg-sheet"
    >
      <div>
        <h2 id="profile-passkeys" className="font-display text-h3 font-semibold">
          Passkeys
        </h2>
        <p className="mt-1 max-w-[60ch] text-micro text-ink-subtle">
          Sign in with your fingerprint, face or a security key. A passkey works only on the address it was
          made on, so make one on each address you use.
        </p>
      </div>
      {items.length === 0 && !list.isPending ? (
        <p className="text-ui text-ink-subtle">No passkeys yet.</p>
      ) : null}
      {items.map((p) => (
        <div key={p.id} className="flex min-h-12 flex-wrap items-center gap-3 rounded-sm px-1 py-2">
          <div className="flex min-w-0 flex-1 basis-48 flex-col">
            <span className="text-ui font-semibold text-ink">{p.name}</span>
            <span className="break-words text-micro text-ink-subtle">
              {p.address ? `Works on ${p.address}` : "Made before addresses were recorded"}
              {when(p.createdAt) ? `, added ${when(p.createdAt)}` : ""}
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="!text-error-ink"
            aria-label={`Remove ${p.name}`}
            onClick={() => setRemoving({ id: p.id, name: p.name })}
          >
            Remove
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="tonal" disabled={!here || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? "Waiting for your device" : "Add a passkey"}
        </Button>
        {here ? (
          <span className="text-micro text-ink-subtle">
            It will work on {typeof window === "undefined" ? "this address" : window.location.hostname}.
          </span>
        ) : (
          <span className="text-micro text-ink-subtle">{PASSKEY_ADDRESS_WORDS}</span>
        )}
      </div>
      {add.error ? (
        <p role="alert" className="text-micro text-error-ink">
          {add.error.message}
        </p>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => {
          if (!o) setRemoving(null);
        }}
        title={`Remove ${removing?.name ?? "this passkey"}?`}
        confirmLabel="Remove"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => removing && remove.mutate(removing.id)}
      >
        <p>You will no longer be able to sign in with it. Your other ways in are not affected.</p>
      </ConfirmDialog>
    </section>
  );
}
