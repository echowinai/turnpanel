import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Callout, Group, Loaded, Outcome } from "../design/kit";
import { ModelPicker } from "../models/ModelPicker";
import { useShellSpaces } from "../shell/context";

/** One space's background model: a picker that saves as soon as a model is chosen. */
function SpaceBackground({ space }: { space: Space }) {
  const client = useQueryClient();
  const can = useCan(space);
  const settings = useTool("space.settings.get", {}, { space: space.id });
  const models = useTool("models.list", { spaceId: space.id });
  const save = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("space.settings.get", space.id) }),
  });
  const mayEdit = can("space.settings.set");
  return (
    <li className="flex flex-col gap-3 rounded-md bg-well p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="min-w-40 flex-1 truncate text-ui font-semibold">{space.name}</h3>
        <div className="w-full sm:w-72">
          <Loaded
            query={settings}
            label={`Loading ${space.name}'s background model`}
            skeleton={<div aria-busy="true" className="skeleton h-10 w-full" />}
          >
            {(s) => (
              <ModelPicker
                label={`Background model for ${space.name}`}
                spaceId={space.id}
                value={s.backgroundModel}
                allowDefault
                defaultLabel="Off"
                className={mayEdit ? "" : "pointer-events-none opacity-60"}
                onChange={(id) => {
                  if (mayEdit) save.mutate({ backgroundModel: id });
                }}
              />
            )}
          </Loaded>
        </div>
      </div>
      {settings.data ? (
        <Disclosure space={space} id={settings.data.backgroundModel} models={models.data?.items} />
      ) : null}
      {!mayEdit ? <p className="text-micro text-ink-subtle">Only a space admin can change it.</p> : null}
      <Outcome error={save.error} />
    </li>
  );
}

function Disclosure({
  space,
  id,
  models,
}: {
  space: Space;
  id: string | null;
  models: { id: string; name: string; kind: string; provider?: string | undefined }[] | undefined;
}) {
  if (!id) {
    return (
      <p className="text-micro text-ink-muted">
        Off. {space.name} keeps working, but finished jobs keep their first words as a title and memory is not
        curated on its own. You can still ask an agent to remember something or write a skill.
      </p>
    );
  }
  const m = models?.find((x) => x.id === id);
  if (m && m.kind !== "local") {
    return (
      <Callout tone="warning">
        This model is online. After each job,{" "}
        {m.kind === "hosted" ? "TurnPanel" : (m.provider ?? "its provider")} receives the job's text to title
        it and curate memory, and it can use paid credit.
      </Callout>
    );
  }
  return (
    <p className="text-micro text-ink-muted">
      {m
        ? `${m.name} runs on this cluster, so nothing leaves it.`
        : "Not in the model list right now. Choose another or check that its node is up."}
    </p>
  );
}

/**
 * The background model of each space (v1's Agent models): the `background_model` setting. It is the model that
 * titles finished jobs and curates the space's memory and skills afterwards, so it works unasked in the
 * background. Choose a provider model; background work can incur provider usage charges.
 */
export function Background() {
  const { spaces } = useShellSpaces();
  return (
    <Group
      title="Background model"
      note="Titles finished jobs and curates each space's memory and skills afterwards, without being asked. A small, fast model is enough. Each job still picks its own model for its own work."
    >
      {spaces.length === 0 ? (
        <p className="text-ui text-ink-muted">There are no spaces yet.</p>
      ) : (
        <ul aria-label="Background model by space" className="flex flex-col gap-3">
          {spaces.map((s) => (
            <SpaceBackground key={s.id} space={s} />
          ))}
        </ul>
      )}
    </Group>
  );
}
