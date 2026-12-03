import { useState } from "react";
import { Page, RadioGroup } from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";
import { SpaceActivity } from "./ActivityList";
import { RunsFeed } from "./RunsFeed";

type Tab = "runs" | "log";

/**
 * The space's Activity (screens.md §2): the runs its automations started, and its slice of the audit log in
 * plain words.
 */
export function ActivityPage() {
  const space = useSpace();
  const [tab, setTab] = useState<Tab>("runs");
  return (
    <Page title="Activity" description="What this space did on its own, and what people and jobs did in it.">
      <RadioGroup<Tab>
        variant="segmented"
        label="Show"
        value={tab}
        onValueChange={setTab}
        className="self-start"
        options={[
          { value: "runs", label: "Runs" },
          { value: "log", label: "Log" },
        ]}
      />
      {tab === "runs" ? <RunsFeed space={space} /> : <SpaceActivity spaceId={space.id} />}
    </Page>
  );
}
