import { useCan } from "../api/capabilities";
import { Group } from "../design/kit";
import { useShellSpaces } from "../shell/context";
import { BackgroundAgentPicker } from "./BackgroundAgentPicker";

function SpaceBackground({ space }: { space: ReturnType<typeof useShellSpaces>["spaces"][number] }) {
  const can = useCan(space);
  return (
    <li className="flex flex-col gap-3 rounded-md bg-well p-4">
      <h3 className="text-ui font-semibold">{space.name}</h3>
      <BackgroundAgentPicker spaceId={space.id} mayEdit={can("space.settings.set")} />
    </li>
  );
}

export function Background() {
  const { spaces } = useShellSpaces();
  return (
    <Group
      title="Background agents"
      note="Reviews corrections and verified fixes for shared memories and skills. Background turns use the selected agent's account and may count toward its usage limits."
    >
      {spaces.length === 0 ? (
        <p className="text-ui text-ink-muted">There are no spaces yet.</p>
      ) : (
        <ul aria-label="Background agent by space" className="flex flex-col gap-3">
          {spaces.map((space) => (
            <SpaceBackground key={space.id} space={space} />
          ))}
        </ul>
      )}
    </Group>
  );
}
