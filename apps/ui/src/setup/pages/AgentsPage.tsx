import { Button } from "../../design/button";
import { pluralise } from "../../design/format";
import { Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { AgentGrid } from "../AgentGrid";
import { useSetup } from "../context";

/** "Which coding agents do you use?" (screens.md section 3.1, step 3). The agents are installed on the next page. */
export function AgentsPage() {
  const { picked, setPicked, advance, back } = useSetup();
  return (
    <>
      <StepHeading
        title="Which agents do you use?"
        intro="Pick any number. They are installed in your first space, and you can add more later."
      />
      <Rise>
        <AgentGrid picked={picked} onChange={setPicked} />
      </Rise>
      <StepFooter
        onBack={() => back("agents")}
        primary={
          <Button variant="primary" onClick={() => advance("agents", "done")}>
            {picked.length > 0
              ? `Continue with ${pluralise(picked.length, "agent", "agents")}`
              : "Continue with pi only"}
          </Button>
        }
      />
    </>
  );
}
