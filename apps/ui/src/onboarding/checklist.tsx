import { CheckIcon } from "@heroicons/react/20/solid";
import { XMarkIcon } from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { requestComposerFocus } from "../composer/focus";
import { IconButton } from "../design/button";
import { needsSignIn } from "../harnesses/harness";
import { usableModel } from "../models/availability";

/**
 * The getting-started checklist (screens.md section 3, "Both journeys"): what setup deliberately left for later,
 * 3 to 5 items, the first already ticked. Each item is ticked from a real fact where there is one. It lives on in
 * the app until it is dismissed (this browser) or everything is done.
 */

export interface ChecklistItem {
  id: string;
  title: string;
  detail: string;
  done: boolean;
  /** Where to do it; absent for the item that is already ticked. */
  to?: string;
}

const DISMISSED = "turnpanel.checklist.dismissed";
const HEALTH_LOOKED = "turnpanel.checklist.health";

const read = (key: string): boolean => {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
const write = (key: string, on: boolean): void => {
  try {
    if (on) window.localStorage.setItem(key, "1");
    else window.localStorage.removeItem(key);
  } catch {
    // Private windows can refuse storage; the checklist then simply comes back next time.
  }
};

/** The items for the workspace's variant, with the facts that tick them. `loading` until the facts are in. */
export function useChecklist(space: Space | null, variant: "personal" | "server", enabled = true) {
  const me = useSession().data;
  const there = Boolean(space) && enabled;
  const harnesses = useTool("harnesses.list", {}, { space: space?.id, enabled: there });
  const jobs = useTool("jobs.list", {}, { space: space?.id, enabled: there && variant === "personal" });
  const apps = useTool("apps.list", {}, { space: space?.id, enabled: there && variant === "personal" });
  const account = useTool("account.get", {}, { enabled: enabled && variant === "personal" });
  const people = useTool("people.list", {}, { enabled: enabled && variant === "server" });
  const models = useTool("models.list", { spaceId: space?.id }, { enabled: there });
  const settings = useTool("settings.get", {}, { enabled: enabled && variant === "server" });
  const [looked, setLooked] = useState(() => read(HEALTH_LOOKED));
  const sid = space?.id ?? "";

  const others = (harnesses.data?.items ?? []).filter((h) => h.installed && h.id !== "pi");
  const hasModel = !!models.data?.items.some(usableModel);
  const signedIn = hasModel || others.some((h) => !needsSignIn(h, me?.id ?? ""));

  const items: ChecklistItem[] =
    variant === "personal"
      ? [
          {
            id: "ready",
            title: "Your workspace",
            detail: space ? space.name : "Create a space to start.",
            done: Boolean(space),
          },
          {
            id: "sign-in",
            title: "Connect an agent",
            detail:
              others.length === 0
                ? "Connect a model for Pi or install another agent."
                : "Each agent uses your own account, so jobs can start.",
            done: signedIn,
            to: others.length ? `/spaces/${sid}/settings/tools` : "/settings/models?tab=providers",
          },
          {
            id: "job",
            title: "Start your first job",
            detail: "Describe what you want done and pick an agent.",
            done: (jobs.data?.items.length ?? 0) > 0,
            ...(space ? { to: `/spaces/${sid}/jobs/new` } : {}),
          },
          {
            id: "app",
            title: "Build a tool with the App SDK",
            detail: "Ask an agent for a small app, like a tracker or a calculator.",
            done: (apps.data?.items.length ?? 0) > 0,
            // A job that starts the app, not the empty Apps page: the composer opens with the ask begun.
            to: `/spaces/${sid}/jobs/new?prompt=${encodeURIComponent("Help me make an app for ")}`,
          },
          {
            id: "account",
            title: "Connect a TurnPanel account",
            detail: "Reach your workspace from your phone through the tunnel.",
            done: account.data?.connected === true,
            to: "/settings/account",
          },
        ]
      : [
          {
            id: "ready",
            title: "Your organization",
            detail: space ? space.name : "Create a space to start.",
            done: Boolean(space),
          },
          {
            id: "invite",
            title: "Invite your team",
            detail: "Send invitations by email, or share a link.",
            done: (people.data?.items.length ?? 0) > 1,
            to: "/settings/people",
          },
          {
            id: "model",
            title: "Add a model provider",
            detail: "Choose a provider or your own endpoint for Pi.",
            done: hasModel,
            to: "/settings/models",
          },
          {
            id: "email",
            title: "Set up outgoing email",
            detail: "Needed for invitations by email and sign-in codes.",
            done: settings.data?.email.configured === true,
            to: "/settings/email",
          },
          {
            id: "health",
            title: "Check Health",
            detail: "See that everything the organization depends on is working.",
            done: looked,
            to: "/settings/health",
          },
        ];

  const facts = [harnesses, jobs, apps, account, people, models, settings];
  const loading = facts.some((q) => q.isPending && q.fetchStatus !== "idle");
  const markHealthLooked = () => {
    write(HEALTH_LOOKED, true);
    setLooked(true);
  };
  return { items, loading, markHealthLooked };
}

function Tick({ done }: { done: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full transition-colors duration-[240ms] ${
        done ? "bg-accent text-sheet" : "border-[1.5px] border-ink-subtle/45"
      }`}
    >
      {done ? <CheckIcon className="size-3.5" /> : null}
    </span>
  );
}

/** The list itself, shared by the done page and the in-app card. */
export function ChecklistItems({
  items,
  onGo,
}: {
  items: readonly ChecklistItem[];
  onGo?: (item: ChecklistItem) => void;
}) {
  return (
    <ul className="flex flex-col">
      {items.map((item) => (
        <li key={item.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
          <Tick done={item.done} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className={`text-ui font-semibold ${item.done ? "text-ink-muted" : "text-ink"}`}>
              {item.title}
              <span className="sr-only">{item.done ? " (done)" : " (to do)"}</span>
            </p>
            <p className="text-ui text-ink-muted">{item.detail}</p>
          </div>
          {!item.done && item.to ? (
            <Link
              to={item.to}
              onClick={() => onGo?.(item)}
              className="shrink-0 self-center rounded-xs px-1 text-ui font-medium link"
            >
              Open
              <span className="sr-only"> {item.title}</span>
            </Link>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * The card at the top of the new job page (workspace admins): where the checklist lives in the app. It is
 * visible without being in the way, it can be dismissed, and it goes by itself once everything is done.
 */
export function GettingStarted({ space }: { space: Space }) {
  const me = useSession().data;
  const admin = me ? isAdminRole(me.role) : false;
  const machine = useTool("machine.get", {}, { enabled: admin });
  const [dismissed, setDismissed] = useState(() => read(DISMISSED));
  const variant = machine.data?.variant ?? "server";
  const { items, loading, markHealthLooked } = useChecklist(space, variant, admin && Boolean(machine.data));
  if (!admin || dismissed || !machine.data || loading) return null;
  const doneCount = items.filter((i) => i.done).length;
  if (doneCount === items.length) return null;
  return (
    <section
      aria-labelledby="getting-started"
      className="flex flex-col gap-3 rounded-lg border border-line bg-well p-4"
    >
      <header className="flex items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 id="getting-started" className="font-display text-body font-semibold text-ink">
            Getting started
          </h2>
          <p className="text-micro text-ink-subtle">
            {doneCount} of {items.length} done
          </p>
        </div>
        <IconButton
          label="Dismiss the getting-started checklist"
          className="-mr-2 shrink-0 coarse:size-11"
          onClick={() => {
            write(DISMISSED, true);
            setDismissed(true);
          }}
        >
          <XMarkIcon aria-hidden="true" className="size-5" />
        </IconButton>
      </header>
      <ChecklistItems
        items={items}
        onGo={(i) => {
          if (i.id === "health") markHealthLooked();
          // The card sits on the new job page, so "Start your first job" is already here: go to the message box.
          if (i.id === "job") requestComposerFocus();
        }}
      />
    </section>
  );
}
