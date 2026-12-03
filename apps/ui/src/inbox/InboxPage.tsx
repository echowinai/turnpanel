import { Page } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { Sheet } from "../shell/Sheet";
import { useSpace } from "../spaces/SpaceLayout";
import { InboxList } from "./InboxList";

/** `/inbox`: everything that reached the person, across every space, with each row's space named. */
export function InboxPage() {
  const { spaces } = useShellSpaces();
  return (
    <Sheet label="Inbox">
      <Page title="Inbox" description="What needs you and what finished, across your spaces.">
        <InboxList spaces={spaces} />
      </Page>
    </Sheet>
  );
}

/** `/spaces/:spaceId/inbox`: the same inbox, only this space's notifications. */
export function SpaceInboxPage() {
  const space = useSpace();
  return (
    <Page title="Inbox" description={`What needs you and what finished in ${space.name}.`}>
      <InboxList spaceId={space.id} />
    </Page>
  );
}
