import { TrashIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { ConfirmDialog, EmptyState, ErrorBlock, Group, ListRow, RowsSkeleton } from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";

/** The space's Browser settings (screens.md section 5): the browser's app data. */
export function BrowserSettings() {
  const space = useSpace();
  const can = useCan(space);
  return can("browser.sites") ? (
    <AppData space={space} />
  ) : (
    <p className="text-ui text-ink-muted">
      Only people who may see the browser's app data can open this page.
    </p>
  );
}

/**
 * The space browser's app data (browser.md section 2): the sites that keep data in it (cookies, which hold their
 * sign-ins), as domain names and counts, never values, listed as soon as the page opens (which starts the browser
 * if it is off). Space admins can clear one site or everything.
 */
export function AppData({ space }: { space: ReturnType<typeof useSpace> }) {
  const spaceId = space.id;
  const spaceName = space.name;
  const [confirmAll, setConfirmAll] = useState(false);
  const can = useCan(space);
  const sites = useTool("browser.sites", {}, { space: spaceId });
  const clear = useToolMutation("browser.clearData", { space: spaceId });
  const mayClear = can("browser.clearData");
  return (
    <Group
      title="App data"
      note={`What sites keep in the space's browser: cookies and the sign-ins they hold. Anyone who can start a job in ${spaceName} can act as these accounts.`}
      actions={
        mayClear && (sites.data?.sites.length ?? 0) > 0 ? (
          <Button size="sm" variant="danger" onClick={() => setConfirmAll(true)}>
            Clear everything
          </Button>
        ) : null
      }
    >
      {sites.isPending ? (
        <RowsSkeleton label="Loading the app data" rows={2} />
      ) : sites.isError ? (
        <ErrorBlock error={sites.error} onRetry={() => void sites.refetch()} />
      ) : sites.data.sites.length === 0 ? (
        <EmptyState title="No app data">No site keeps anything in the browser yet.</EmptyState>
      ) : (
        <ul aria-label="App data" className="flex flex-col gap-1 rounded-md bg-well p-1">
          {sites.data.sites.map((s) => (
            <ListRow
              key={s.domain}
              title={s.domain}
              detail={`${s.cookies} ${s.cookies === 1 ? "cookie" : "cookies"}${s.lastUsed ? `, last used ${new Date(s.lastUsed).toLocaleDateString()}` : ""}`}
              trailing={
                mayClear ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Clear ${s.domain}`}
                    disabled={clear.isPending}
                    onClick={() =>
                      clear.mutate(
                        { scope: "site", origin: `https://${s.domain}` },
                        { onSuccess: () => void sites.refetch() },
                      )
                    }
                  >
                    <TrashIcon aria-hidden="true" className="size-4" />
                    Clear
                  </Button>
                ) : null
              }
            />
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title="Clear all app data?"
        confirmLabel="Clear everything"
        danger
        pending={clear.isPending}
        error={clear.error}
        onConfirm={() =>
          clear.mutate(
            { scope: "all" },
            {
              onSuccess: () => {
                setConfirmAll(false);
                void sites.refetch();
              },
            },
          )
        }
      >
        Every site is signed out, for every job in {spaceName}. Someone has to sign in again.
      </ConfirmDialog>
    </Group>
  );
}
