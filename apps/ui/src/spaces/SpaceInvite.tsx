import { UserPlusIcon } from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { lazy, Suspense, useState } from "react";
import { useCan } from "../api/capabilities";
import { useSignInMethods } from "../auth/turnpanel";

const SpaceInviteDialog = lazy(() =>
  import("./SpaceInviteDialog").then((m) => ({ default: m.SpaceInviteDialog })),
);

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** The addresses in what was typed or pasted: split on commas, semicolons, spaces and new lines. */
export function emailsIn(text: string): { emails: string[]; rest: string } {
  const parts = text.split(/[\s,;]+/).filter(Boolean);
  const emails = parts.filter((p) => EMAIL.test(p));
  return { emails, rest: parts.filter((p) => !EMAIL.test(p)).join(" ") };
}

/**
 * Whether the Invite button shows for this space (screens.md section 2): never in TurnPanel Personal, which has
 * nobody else; only for a regular space (the Computer space has no members, a local space only organization
 * admins); and only for someone who may invite to the organization, since inviting someone new does.
 */
export function useCanInviteToSpace(space: Space): boolean {
  const methods = useSignInMethods().data;
  const can = useCan(space);
  return (
    methods !== undefined &&
    methods.personal !== true &&
    space.kind === "regular" &&
    can("people.invite") &&
    can("space.members.set")
  );
}

/** The small Invite button under the space's name in the panel header. */
export function SpaceInviteButton({ space }: { space: Space }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        data-space-invite=""
        onClick={() => setOpen(true)}
        aria-label={`Invite people to ${space.name}`}
        title={`Invite people to ${space.name}`}
        className="inline-flex h-6 items-center gap-1 rounded-full border border-line bg-sheet px-2 text-micro font-medium text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:h-8 coarse:px-3"
      >
        <UserPlusIcon aria-hidden="true" className="size-3.5" />
        Invite
      </button>
      {open ? (
        <Suspense fallback={null}>
          <SpaceInviteDialog space={space} open={open} onOpenChange={setOpen} />
        </Suspense>
      ) : null}
    </>
  );
}
