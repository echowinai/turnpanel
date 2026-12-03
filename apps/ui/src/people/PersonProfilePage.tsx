import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { usePersonalAccess } from "../auth/turnpanel";
import { PersonAvatar } from "../design/avatar";
import { Button } from "../design/button";
import { ConfirmDialog, ErrorBlock, Outcome, Select } from "../design/kit";
import { Time } from "../design/time";
import { Sheet } from "../shell/Sheet";
import { GithubAccountCard, GithubIntegrationsLink } from "./GithubAccountCard";
import { HarnessAccountsCard } from "./HarnessAccountsCard";
import { PasskeysCard } from "./PasskeysCard";
import { ROLE_OPTIONS, roleWord } from "./roles";
import { TurnpanelAccountCard } from "./TurnpanelAccountCard";
import { YourProfileCard } from "./YourProfileCard";

const day = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })
    : null;

const LIST = "flex flex-col gap-1 rounded-md bg-well p-2";
const ROW =
  "flex min-h-10 w-full items-center gap-2 rounded-sm px-3 py-2 text-left text-ui text-ink transition-colors duration-150 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-11";

/** The same box as the loaded lists, with bones, so nothing moves when they arrive. */
function ListBones() {
  return (
    <ul className={LIST} aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <li key={i} className="flex min-h-10 items-center gap-2 px-3 py-2">
          <span className="skeleton h-4 w-5 shrink-0" />
          <span className={`skeleton h-4 ${i === 1 ? "w-32" : "w-44"}`} />
        </li>
      ))}
    </ul>
  );
}

/**
 * `/people/:personId`: one person. Who they are, which spaces the two of you share, what they have been doing
 * there lately and, for an admin, the same role and remove controls the People list has. What is shown is
 * already limited to what you may know: you see only the spaces and jobs you reach yourself.
 */
export function PersonProfilePage() {
  const { personId = "" } = useParams();
  const me = useSession().data;
  const can = useCan();
  const client = useQueryClient();
  const navigate = useNavigate();
  const profile = useTool("people.get", { personId });
  // Personal has no passkeys or TurnPanel account links to manage (screens.md section 7, decided 2026-10-30).
  const { personal } = usePersonalAccess();
  const [removing, setRemoving] = useState(false);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["tool", "people.get"] });
    void client.invalidateQueries({ queryKey: toolKey("people.list", null) });
  };
  const setRole = useToolMutation("people.setRole", { onSuccess: refresh });
  const remove = useToolMutation("people.remove", {
    onSuccess: () => {
      refresh();
      navigate("/settings/people");
    },
  });
  const isSelf = me?.id === personId;
  const admin = can("people.setRole");
  const p = profile.data;
  const name = p ? p.name || p.email || "You" : "";
  const facts = p
    ? [
        roleWord(p.role),
        p.removedAt ? "Removed" : null,
        p.email || null,
        day(p.createdAt) ? `Joined ${day(p.createdAt)}` : null,
        day(p.lastSignInAt) ? `Last signed in ${day(p.lastSignInAt)}` : null,
      ].filter(Boolean)
    : [];

  return (
    <Sheet label={name || "Person"}>
      <div className="mx-auto w-full max-w-[960px] px-4 py-8 sm:px-6 sm:py-10">
        <p className="mb-3 text-micro font-semibold uppercase tracking-wide text-ink-subtle">
          {admin ? (
            <Link to="/settings/people" className="text-splash-ink underline-offset-2 hover:underline">
              All people
            </Link>
          ) : (
            "People"
          )}
        </p>

        {profile.isError ? (
          profile.error.code === "not_found" ? (
            <div>
              <h1 className="font-display text-h2 font-semibold">People</h1>
              <p className="mt-2 text-ui text-ink-muted">
                That person isn't in this organization, or you can't see them.
              </p>
            </div>
          ) : (
            <ErrorBlock error={profile.error} onRetry={() => void profile.refetch()} />
          )
        ) : (
          <>
            <header className="mb-10 flex items-center gap-4">
              {p ? (
                <PersonAvatar name={name} id={p.id} image={p.image} size="lg" />
              ) : (
                <span className="skeleton size-16 shrink-0 rounded-full" />
              )}
              <div className="min-w-0">
                {p ? (
                  <>
                    <h1 className="break-words font-display text-h1 font-semibold">{name}</h1>
                    <p className="mt-1 min-h-[1.125rem] text-micro text-ink-subtle">{facts.join(" · ")}</p>
                  </>
                ) : (
                  <>
                    <span className="skeleton block h-8 w-56 max-w-full" />
                    <span className="skeleton mt-2 block h-4 w-72 max-w-full" />
                  </>
                )}
              </div>
            </header>

            {isSelf ? (
              <div className="mb-10">
                <YourProfileCard image={p?.image} />
              </div>
            ) : null}

            {isSelf || (admin && p && !p.removedAt) ? (
              <div className="mb-10">
                <HarnessAccountsCard personId={personId} self={isSelf} />
              </div>
            ) : null}

            {isSelf || (admin && p && !p.removedAt) ? (
              <div className="mb-10">
                {isSelf ? <GithubIntegrationsLink /> : <GithubAccountCard personId={personId} self={false} />}
              </div>
            ) : null}

            {isSelf && !personal ? (
              <div className="mb-10">
                <PasskeysCard />
              </div>
            ) : null}

            {!personal && (isSelf || (admin && p && !p.removedAt)) ? (
              <div className="mb-10">
                <TurnpanelAccountCard personId={personId} self={isSelf} />
              </div>
            ) : null}

            <div className="grid gap-10 md:grid-cols-2">
              <section aria-labelledby="profile-spaces">
                <h2 id="profile-spaces" className="mb-3 font-display text-h3 font-semibold">
                  Spaces you share
                </h2>
                {!p ? (
                  <ListBones />
                ) : p.spaces.length === 0 ? (
                  <p className="text-ui text-ink-muted">You don't share a space yet.</p>
                ) : (
                  <ul className={LIST}>
                    {p.spaces.map((s) => (
                      <li key={s.id}>
                        <Link to={`/spaces/${s.id}`} className={ROW}>
                          <span
                            aria-hidden="true"
                            className="w-5 shrink-0 text-center text-body leading-none"
                          >
                            {s.icon?.trim() || "·"}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                          <span className="shrink-0 text-micro text-ink-subtle">
                            {s.role.charAt(0).toUpperCase() + s.role.slice(1)}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section aria-labelledby="profile-recent">
                <h2 id="profile-recent" className="mb-3 font-display text-h3 font-semibold">
                  Recent activity
                </h2>
                {!p ? (
                  <ListBones />
                ) : p.recentJobs.length === 0 ? (
                  <p className="text-ui text-ink-muted">Nothing lately in the spaces you share.</p>
                ) : (
                  <ul className={LIST}>
                    {p.recentJobs.map((j) => (
                      <li key={j.id}>
                        <Link to={`/spaces/${j.spaceId}/jobs/${j.id}`} className={`${ROW} justify-between`}>
                          <span className="min-w-0 truncate">{j.title || "New job"}</span>
                          <span className="flex shrink-0 items-center gap-2 text-micro text-ink-subtle">
                            {j.spaceName}
                            <Time iso={j.updatedAt} />
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            {admin && p && !p.removedAt && p.role !== "owner" && !isSelf ? (
              <section aria-labelledby="profile-manage" className="mt-12">
                <h2 id="profile-manage" className="mb-3 font-display text-h3 font-semibold">
                  Manage
                </h2>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-well px-4 py-3 [&_.bg-well]:!bg-sheet">
                  <span className="text-ui font-medium">Organization role</span>
                  <div className="flex items-center gap-2">
                    <div className="w-36">
                      <Select
                        label={`Role of ${name}`}
                        value={p.role as "admin" | "auditor" | "member"}
                        disabled={setRole.isPending}
                        onValueChange={(role) => setRole.mutate({ personId: p.id, role })}
                        options={ROLE_OPTIONS}
                      />
                    </div>
                    {can("people.remove") ? (
                      <Button variant="danger" onClick={() => setRemoving(true)}>
                        Remove
                      </Button>
                    ) : null}
                  </div>
                </div>
                <Outcome error={setRole.error} />
              </section>
            ) : null}
          </>
        )}
      </div>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${name || "this person"}?`}
        confirmLabel="Remove"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ personId })}
      >
        <p>
          Their sessions and API keys end at once and they leave every space. Automations that run as them
          pause. Their history is kept.
        </p>
      </ConfirmDialog>
    </Sheet>
  );
}
