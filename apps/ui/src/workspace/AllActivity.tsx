import { AllSpacesActivity } from "../activity/ActivityList";
import { Page } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { Sheet } from "../shell/Sheet";

/** `/workspace/activity`: what is happening across every space. The one workspace page that isn't a setting. */
export function AllActivity() {
  const { spaces } = useShellSpaces();
  return (
    <Sheet label="Activity across spaces">
      <Page title="Activity across spaces">
        <AllSpacesActivity spaces={spaces} />
      </Page>
    </Sheet>
  );
}
