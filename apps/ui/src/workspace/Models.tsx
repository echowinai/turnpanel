import { useSearchParams } from "react-router";
import { useTool } from "../api/hooks";
import { Page } from "../design/kit";
import { Segmented } from "../design/segmented";
import { Background } from "../models-page/Background";
import { Providers } from "../models-page/Providers";

const TABS = [
  { id: "providers", label: "Providers" },
  { id: "background", label: "Background" },
] as const;

/** Inference is supplied by providers or endpoints managed outside TurnPanel. */
export function ModelsPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "background" ? "background" : "providers";
  const models = useTool("models.list", {});
  return (
    <Page
      title="Models"
      description="Connect providers or your own inference endpoint, and choose background agents."
    >
      <div className="flex flex-col gap-8">
        <Segmented
          label="Models sections"
          segments={TABS}
          value={tab}
          onChange={(next) => setParams({ tab: next }, { replace: true })}
        />
        {tab === "background" ? <Background /> : <Providers hosted={models.data?.hostedModels} />}
      </div>
    </Page>
  );
}
