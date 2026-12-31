import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiError, Space } from "@turnpanel/api";
import { useState } from "react";
import { useApi, useTool } from "../api/hooks";
import { Button, field } from "../design/button";
import { Labeled, Select } from "../design/kit";

export function PiQuickStart({
  spaces,
  initialSpaceId,
}: {
  spaces: Space[];
  initialSpaceId?: string | null;
}) {
  const api = useApi();
  const client = useQueryClient();
  const providers = useTool("providers.list", {});
  const [selected, select] = useState(initialSpaceId ?? "");
  const [name, pick] = useState("");
  const [key, setKey] = useState("");
  const space = spaces.find((s) => s.id === selected) ?? spaces[0];
  const presets = providers.data?.presets ?? [];
  const preset = presets.find((p) => p.name === name);
  const settings = useTool("space.settings.get", {}, { space: space?.id, enabled: !!space && !!preset });
  const current = settings.data?.defaultHarnessModel;
  const isDefault = !current || (current.harness === "pi" && !current.model);
  const connected = providers.data?.items.some(
    (p) => p.name === preset?.name && (p.spaceId === space?.id || !p.spaceId),
  );
  const save = useMutation<string, ApiError>({
    mutationFn: async () => {
      if (!preset || !space) throw new Error("Choose a space and provider.");
      const { name, label, kind, baseUrl, model, keyUrl } = preset;
      const spaceId = space.id;
      await api.callTool("providers.set", {
        spaceId,
        name,
        label,
        kind,
        baseUrl,
        createOnly: true,
        models: [model],
        ...(keyUrl ? { apiKey: key.trim() } : { clearKey: true }),
      });
      setKey("");
      if (isDefault) {
        try {
          const latest = await api.callTool("space.settings.get", {}, { space: spaceId });
          const saved = latest.defaultHarnessModel;
          if (saved && (saved.harness !== "pi" || saved.model)) {
            return "Provider saved. The existing space default was kept.";
          }
          await api.callTool(
            "space.settings.set",
            { defaultHarnessModel: { harness: "pi", model: `${name}/${model.id}` } },
            { space: spaceId },
          );
          await client.invalidateQueries({ queryKey: ["tool", "space.settings.get", spaceId] });
        } catch {
          return "Provider saved. Choose the default model in space settings.";
        }
      }
      return isDefault
        ? "Saved as the default for new Pi jobs."
        : "Saved. Choose this model when starting a Pi job.";
    },
    onSettled: async () => {
      await Promise.all(
        ["providers.list", "models.list"].map((tool) =>
          client.invalidateQueries({ queryKey: ["tool", tool] }),
        ),
      );
    },
  });
  if (!space || !presets.length) return null;
  function reset() {
    setKey("");
    save.reset();
  }
  return (
    <form
      className="flex flex-col gap-3 rounded-md border border-line bg-sheet p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (
          preset &&
          !save.isPending &&
          !save.data &&
          !connected &&
          settings.data &&
          (!preset.keyUrl || key.trim())
        )
          save.mutate();
      }}
    >
      <h3 className="text-ui font-semibold">Optional external providers for Pi</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Pi provider">
          <Select
            label="Pi provider"
            disabled={save.isPending}
            value={preset?.name ?? ""}
            onValueChange={(id) => {
              reset();
              pick(id);
            }}
            options={[
              { value: "", label: "Choose a provider" },
              ...presets.map((p) => ({ value: p.name, label: p.label + (p.keyUrl ? "" : " · No key") })),
            ]}
          />
        </Labeled>
        <Labeled label="Use in space">
          <Select
            label="Use in space"
            disabled={save.isPending}
            value={space.id}
            onValueChange={(id) => {
              reset();
              select(id);
            }}
            options={spaces.map((s) => ({ value: s.id, label: s.name }))}
          />
        </Labeled>
      </div>
      {preset ? (
        <>
          <p className="break-all text-micro text-ink-muted">
            {new URL(preset.baseUrl).hostname} · {preset.model.id}
          </p>
          <p className="text-ui text-ink-muted">
            Everyone in {space.name} can use this provider. Prompts, files in context and tool results may
            reach external models.{" "}
            {preset.keyUrl
              ? preset.name === "nvidia"
                ? "NVIDIA offers free access for development and testing."
                : preset.name === "groq-oss"
                  ? "Use a free-plan key. Paid accounts may incur charges."
                  : "OpenRouter chooses a free model for each request."
              : "Use public data only. Small prompts and occasional requests work best. Longer jobs may hit limits."}
          </p>
          {save.error && (
            <p role="alert" className="text-ui text-error-ink">
              {save.error.message}
            </p>
          )}
          {save.data || connected ? (
            <p role="status" className="text-ui text-ink-muted">
              {save.data ?? "This provider is already configured. Manage it under Online providers."}
            </p>
          ) : (
            <>
              {preset.keyUrl && (
                <Labeled
                  label={`${preset.label} API key`}
                  hint={
                    <a className="link" href={preset.keyUrl} target="_blank" rel="noreferrer">
                      Get a key
                    </a>
                  }
                >
                  <input
                    className={field}
                    type="password"
                    autoComplete="off"
                    required
                    disabled={save.isPending}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                  />
                </Labeled>
              )}
              {settings.error && <p role="alert">{settings.error.message}</p>}
              <Button
                type="submit"
                className="self-start"
                disabled={save.isPending || !settings.data || (!!preset.keyUrl && !key.trim())}
              >
                {save.isPending ? "Saving…" : isDefault ? "Set as Pi default" : "Add to Pi"}
              </Button>
            </>
          )}
        </>
      ) : (
        <p className="text-ui text-ink-muted">
          Choose a provider to review where your prompts and files may be sent.
        </p>
      )}
    </form>
  );
}
