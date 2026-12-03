import { CommandLineIcon } from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useApi, useStream } from "../api/hooks";
import { Button } from "../design/button";
import { EmptyState, PageHeader } from "../design/kit";
import { onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { TerminalSurface } from "./TerminalSurface";
import { type SpaceTerminals, terminalsFor, useTerminalTabs } from "./tabs";

/** Whether this person gets a terminal here: a member (Act) in a space with a VM. */
export function useTerminalAllowed(space: Space | undefined): boolean {
  const can = useCan(space);
  return Boolean(space) && space?.kind === "regular" && can("terminal.open");
}

/** The space's tabs, once there is a stream to run them on. */
export function useSpaceTerminals(spaceId: string | undefined, enabled: boolean): SpaceTerminals | null {
  const api = useApi();
  const stream = useStream();
  if (!enabled || !spaceId || !stream) return null;
  return terminalsFor(spaceId, api, stream);
}

/** `/spaces/:id/terminal` (screens.md section 2, Terminal): the space's terminals, full height, with tabs. */
export function TerminalPage() {
  const space = useSpace();
  const [search] = useSearchParams();
  const requested = search.get("session");
  const api = useApi();
  const allowed = useTerminalAllowed(space);
  const tabs = useSpaceTerminals(space.id, allowed);
  useTerminalTabs(tabs);
  useEffect(() => {
    if (!tabs) return;
    let cancelled = false;
    void (async () => {
      await tabs.restore(!requested);
      if (!requested) return;
      const listed = await api.callTool("terminal.list", {}, { space: space.id });
      const session = listed.items.find((t) => t.terminalId === requested);
      if (session && !cancelled) tabs.attach(session);
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tabs, requested, api, space.id]);

  if (onHost(space))
    return (
      <div className="flex w-full flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
        <PageHeader title="Terminal" />
        <EmptyState title="No terminal here">
          Terminals run in a space's sandbox VM. {space.name} runs directly on this machine, so open a
          terminal on the machine itself.
        </EmptyState>
      </div>
    );
  if (!allowed)
    return (
      <div className="flex w-full flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
        <PageHeader title="Terminal" />
        <EmptyState title="Terminals are for members">
          You can view this space, but a terminal acts in it. Ask a space admin to make you a member.
        </EmptyState>
      </div>
    );

  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-3 px-4 pt-4 pb-3 max-sm:px-2 max-sm:pt-2 sm:px-6 sm:pt-6">
      <div className="max-sm:hidden">
        <PageHeader
          title="Terminal"
          description={`A shell as your own Linux user in ${space.name}'s VM. Press Ctrl+\` for the quick terminal on any page.`}
        />
      </div>
      {tabs ? (
        tabs.phase === "ready" && tabs.tabs.length === 0 ? (
          <EmptyState
            title="No terminals open"
            action={
              <Button variant="primary" onClick={() => tabs.open()}>
                <CommandLineIcon aria-hidden="true" className="size-4" />
                New terminal
              </Button>
            }
          >
            Open one to run commands in the space's VM.
          </EmptyState>
        ) : (
          <TerminalSurface tabs={tabs} variant="page" />
        )
      ) : null}
    </div>
  );
}
