import { Page } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { Sheet } from "../shell/Sheet";
import { useSpace } from "../spaces/SpaceLayout";
import { InboxList } from "./InboxList";

/** `/inbox`: unified triage center for waiting approvals, Director's Kanban backlog for you, and space updates. */
export function InboxPage() {
  const { spaces } = useShellSpaces();
  return (
    <Sheet label="Inbox">
      <Page
        title="Inbox"
        description="Decisions, feedback, approvals, and updates collected across your spaces."
      >
        <InboxList spaces={spaces} />
      </Page>
    </Sheet>
  );
}

/** `/spaces/:spaceId/inbox`: the same redesigned inbox, scoped to one space. */
export function SpaceInboxPage() {
  const space = useSpace();
  return (
    <Page title="Inbox" description={`Decisions, approvals, and updates in ${space.name}.`}>
      <InboxList spaceId={space.id} />
    </Page>
  );
}
