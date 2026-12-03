import { ClipboardDocumentIcon, RocketLaunchIcon, UserGroupIcon } from "@heroicons/react/24/outline";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { Button } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { buttonLinkClass } from "../design/link-button";
import { toast } from "../design/toast";

/**
 * Where first-run onboarding stands for this person (screens.md section 3): whether they may set the organization
 * up, whether they finished, and whom to ask otherwise. Only signed-in people ask.
 */
export function useOnboarding(enabled = true) {
  const me = useSession().data;
  return useTool("onboarding.get", {}, { enabled: enabled && Boolean(me), staleTime: 30_000 });
}

/**
 * The page for someone who is in no space (screens.md section 2, "No spaces"): an admin is offered the setup that
 * makes the first space, everyone else is told whom to ask, with their email to hand over. Never placeholder copy.
 */
export function NoSpaces({ onCreate, compact = false }: { onCreate?: () => void; compact?: boolean }) {
  const me = useSession().data;
  const onboarding = useOnboarding();
  const admin = me ? isAdminRole(me.role) : false;
  const heading = compact ? "font-display text-h3 font-semibold" : "font-display text-h2 font-semibold";
  if (admin)
    return (
      <section aria-labelledby="no-spaces-title" className="flex flex-col gap-3">
        <RocketLaunchIcon aria-hidden="true" className="size-8 text-splash-ink" />
        <h2 id="no-spaces-title" className={heading}>
          Make your first space
        </h2>
        <p className="text-body text-ink-muted">
          A space holds the files, agents and jobs for one body of work. Setup makes one, connects your agents
          and invites your team, in a few minutes.
        </p>
        <div className="flex flex-wrap gap-2">
          <Link to="/setup" className={buttonLinkClass("primary")}>
            {onboarding.data?.finishedAt ? "Open setup" : "Continue setup"}
          </Link>
          {onCreate ? (
            <Button variant="neutral" onClick={onCreate}>
              Create a space
            </Button>
          ) : null}
        </div>
      </section>
    );
  const contact = onboarding.data?.contact?.name;
  const handle = me?.email ?? me?.name ?? "";
  return (
    <section aria-labelledby="no-spaces-title" className="flex flex-col gap-3">
      <UserGroupIcon aria-hidden="true" className="size-8 text-splash-ink" />
      <h2 id="no-spaces-title" className={heading}>
        No spaces yet
      </h2>
      <p className="text-body text-ink-muted">
        You haven't been added to a space yet.{" "}
        {contact ? `Ask ${contact} to add you.` : "Ask an admin of this organization to add you."}
      </p>
      {handle ? (
        <div>
          <Button
            variant="neutral"
            onClick={() =>
              void writeClipboard(handle).then(
                () => toast({ title: me?.email ? "Email copied" : "Name copied", tone: "success" }),
                () => toast({ title: "Couldn't copy", body: handle, tone: "error" }),
              )
            }
          >
            <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
            {me?.email ? "Copy my email" : "Copy my name"}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
