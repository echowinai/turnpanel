import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Callout, Loaded, SettingsSkeleton } from "../design/kit";

export type Settings = ToolOutput<"settings.get">;

/** Whether the server's own configuration sets any of these keys, so the form is read-only and says so. */
export const managedBy = (settings: Settings, keys: string[]) =>
  settings.managed.filter((m) => keys.includes(m.key));

export function ManagedNote({ settings, keys }: { settings: Settings; keys: string[] }) {
  const managed = managedBy(settings, keys);
  if (managed.length === 0) return null;
  return (
    <Callout tone="info" title="Managed by the server's configuration">
      {managed.map((m) => m.key).join(", ")} {managed.length === 1 ? "is" : "are"} set in the server's
      environment or config file, so {managed.length === 1 ? "it" : "they"} can't be changed here.
    </Callout>
  );
}

export function useSave() {
  const client = useQueryClient();
  return useToolMutation("settings.set", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "settings.get"] });
      void client.invalidateQueries({ queryKey: ["tool", "reaching.address"] });
      // The organization's name also reaches the space panel and the window title through the sign-in methods.
      void client.invalidateQueries({ queryKey: ["sign-in", "methods"] });
    },
  });
}

export const lines = (text: string) =>
  text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Loads the workspace settings for a section that edits them. Only admins may; everyone else is told so. */
export function WithSettings({
  label,
  children,
}: {
  label: string;
  children: (settings: Settings) => React.ReactNode;
}) {
  const can = useCan();
  const settings = useTool("settings.get", {}, { enabled: can("settings.get") });
  if (!can("settings.get"))
    return <Callout tone="info">Only organization admins can change these settings.</Callout>;
  return (
    <Loaded
      query={settings}
      label={`Loading ${label}`}
      skeleton={<SettingsSkeleton label={`Loading ${label}`} rows={4} />}
    >
      {(s) => <div className="flex flex-col gap-10">{children(s)}</div>}
    </Loaded>
  );
}
