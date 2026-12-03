import { toolPresentation } from "@turnpanel/api";

/** The same sentence and emphasized object wherever a tool step appears. */
export function ToolLabel({ presentation }: { presentation: ReturnType<typeof toolPresentation> }) {
  const { sentence, object, tooltip } = presentation;
  const at = object ? sentence.lastIndexOf(object) : -1;
  if (at < 0 || !object) return sentence;
  return (
    <>
      {sentence.slice(0, at)}
      <strong className="font-medium" title={tooltip}>
        {object}
      </strong>
      {sentence.slice(at + object.length)}
    </>
  );
}

/** Groups omit repeated attribution while retaining each step's emphasized object. */
export function ToolGroupLabel({
  calls,
}: {
  calls: readonly (Parameters<typeof toolPresentation>[0] & { callId: string })[];
}) {
  return (
    <>
      {calls.map((call, index) => {
        const label = toolPresentation(call);
        return (
          <span key={call.callId}>
            {index ? " · " : ""}
            <ToolLabel
              presentation={{ ...label, sentence: label.phrase + (call.status === "running" ? "…" : "") }}
            />
          </span>
        );
      })}{" "}
      {calls.some((call) => call.status === "running") ? "" : "using TurnPanel"}
    </>
  );
}
