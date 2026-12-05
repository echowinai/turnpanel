import { useQueryClient } from "@tanstack/react-query";
import { findHarness, spaceTools } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { Callout, Loaded, Outcome, Select } from "../design/kit";
import { needsSignIn } from "../harnesses/harness";
import { HarnessModelPicker } from "../models/HarnessModelPicker";
import { ModelPicker } from "../models/ModelPicker";

export function BackgroundAgentPicker({
  spaceId,
  mayEdit,
  legacy = true,
}: {
  spaceId: string;
  mayEdit: boolean;
  legacy?: boolean;
}) {
  const me = useSession().data;
  const [showLegacy, setShowLegacy] = useState(false);
  const client = useQueryClient();
  const settings = useTool("space.settings.get", {}, { space: spaceId });
  const harnesses = useTool("harnesses.list", {}, { space: spaceId });
  const save = useToolMutation("space.settings.set", {
    space: spaceId,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("space.settings.get", spaceId) }),
  });
  const eligible = (harnesses.data?.items ?? []).filter((h) => h.installed && !needsSignIn(h, me?.id ?? ""));

  return (
    <Loaded query={settings} label="Loading the background agent">
      {(s) => {
        const agent = s.backgroundAgent;
        const current = eligible.find((h) => h.id === agent?.harness);
        const editable = mayEdit && !save.isPending;
        return (
          <div className="flex min-w-0 flex-col gap-3">
            {mayEdit && agent === undefined ? (
              <Callout tone="info">Choose a background agent or turn background work off.</Callout>
            ) : null}
            <Select
              label="Background agent"
              value={agent?.harness ?? (agent === null ? "off" : "choose")}
              options={[
                ...(agent === undefined ? [{ value: "choose", label: "Choose an agent" }] : []),
                ...spaceTools.BACKGROUND_HARNESSES.filter(
                  (id) => eligible.some((h) => h.id === id) || id === agent?.harness,
                ).map((id) => ({ value: id, label: findHarness(id)?.label ?? id })),
                { value: "off", label: "Off" },
              ]}
              disabled={!editable}
              onValueChange={(value) => {
                if (value === "off") save.mutate({ backgroundAgent: null });
                const parsed = spaceTools.backgroundAgentChoice.safeParse({ harness: value, model: null });
                if (parsed.success && eligible.some((h) => h.id === value))
                  save.mutate({ backgroundAgent: parsed.data });
              }}
            />
            {agent && me?.id === agent.personId && !current && harnesses.isSuccess ? (
              <Callout tone="warning">
                Reconnect {findHarness(agent.harness)?.label ?? agent.harness} to resume background work.
              </Callout>
            ) : null}
            {agent?.harness === "pi" && me?.id === agent.personId && mayEdit ? (
              <ModelPicker
                label="Background agent model"
                spaceId={spaceId}
                value={agent.model}
                allowDefault
                defaultLabel="Choose automatically"
                onChange={(model) => {
                  if (editable) save.mutate({ backgroundAgent: { harness: "pi", model } });
                }}
              />
            ) : null}
            {agent && agent.harness !== "pi" && current && me?.id === agent.personId && mayEdit ? (
              <HarnessModelPicker
                presentation="row"
                label="Background agent model"
                spaceId={spaceId}
                harness={current}
                value={agent.model}
                options={agent.modelOptions}
                onChange={(id, modelOptions) => {
                  if (editable)
                    save.mutate({
                      backgroundAgent: {
                        harness: agent.harness,
                        model: id === "default" ? null : id,
                        modelOptions,
                      },
                    });
                }}
              />
            ) : null}
            {mayEdit && !eligible.some((h) => spaceTools.BACKGROUND_HARNESSES.some((id) => h.id === id)) ? (
              <Link
                to={`/spaces/${spaceId}/settings/tools`}
                className="text-ui text-splash-ink hover:underline"
              >
                Connect an agent in Tools
              </Link>
            ) : null}
            {agent && me?.id !== agent.personId && current && mayEdit ? (
              <button
                type="button"
                className="self-start text-ui text-splash-ink hover:underline"
                disabled={!editable}
                onClick={() =>
                  save.mutate({
                    backgroundAgent: {
                      harness: agent.harness,
                      model: agent.model,
                      modelOptions: agent.modelOptions,
                    },
                  })
                }
              >
                {agent.harness === "pi" ? "Use my account" : "Use my sign-in"}
              </button>
            ) : null}
            {mayEdit && legacy ? (
              <details onToggle={(event) => setShowLegacy(event.currentTarget.open)}>
                <summary className="cursor-pointer text-ui text-ink-muted">Legacy provider model</summary>
                {showLegacy ? (
                  <div className="mt-2">
                    <ModelPicker
                      label="Legacy background model"
                      spaceId={spaceId}
                      value={s.backgroundModel ?? null}
                      allowDefault
                      defaultLabel="None"
                      onChange={(id) => {
                        if (editable) save.mutate({ backgroundModel: id });
                      }}
                    />
                    {agent !== undefined && s.backgroundModel ? (
                      <Button
                        size="sm"
                        className="mt-2"
                        disabled={!editable}
                        onClick={() => save.mutate({ backgroundModel: s.backgroundModel })}
                      >
                        Use saved provider model
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </details>
            ) : null}
            <Outcome error={save.error} />
          </div>
        );
      }}
    </Loaded>
  );
}
