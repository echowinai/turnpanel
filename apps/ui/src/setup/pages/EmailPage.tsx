import { useTool } from "../../api/hooks";
import { Button } from "../../design/button";
import { Loaded } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { EmailGroup } from "../../workspace/Email";
import { useSetup } from "../context";

/** SMTP with a test send. Optional: without email, invitations are links an admin shares. */
export function EmailPage() {
  const { advance, back, isLast, skipCost } = useSetup();
  const settings = useTool("settings.get", {});
  return (
    <>
      <StepHeading title="Email" />
      <Loaded query={settings} label="Reading the email settings" rows={3}>
        {(s) => (
          <>
            {s.email.configured ? (
              <Rise>
                <OutcomeBlock tone="success" title="Email is set up">
                  Mail goes through {s.email.host}, from {s.email.from}.
                </OutcomeBlock>
              </Rise>
            ) : null}
            <Rise>
              <EmailGroup settings={s} />
            </Rise>
            <StepFooter
              onBack={() => back("email")}
              onSkip={() => advance("email", "skipped")}
              skipNote={skipCost("email")}
              primary={
                <Button
                  variant="primary"
                  disabled={!s.email.configured}
                  onClick={() => advance("email", "done")}
                >
                  {isLast("email") ? "Finish" : "Continue"}
                </Button>
              }
            />
          </>
        )}
      </Loaded>
    </>
  );
}
