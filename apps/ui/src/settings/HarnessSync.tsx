import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { relativeTime } from "../design/format";
import {
  Check,
  Chip,
  Group,
  Loaded,
  Outcome,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
  Switch,
  type Tone,
} from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";

type Report = ToolOutput<"harnesses.sync.run">;
type Item = Report["items"][number];

const OUTCOME: Record<Item["outcome"], { words: string; tone: Tone }> = {
  exported: { words: "Exported", tone: "success" },
  imported: { words: "Imported", tone: "success" },
  updated: { words: "Updated", tone: "success" },
  skipped: { words: "Skipped", tone: "neutral" },
  conflict: { words: "Conflict", tone: "warning" },
  secret: { words: "Secret", tone: "danger" },
};

/** What a sync imported, skipped and flagged, newest run only. */
function SyncSummary({ report }: { report: Report }) {
  const shown = report.items.filter((i) => i.outcome !== "skipped").slice(0, 50);
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <p className="m-0 text-ui text-ink">
        {`${report.trigger === "person" ? "Imported by hand" : "Synced at a job's turn"} ${relativeTime(report.at)}: ${report.imported} imported, ${report.skipped} skipped, ${report.flagged} flagged. ${report.exported ?? 0} memories delivered to the harness.`}
      </p>
      {shown.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {shown.map((i) => (
            <li
              key={`${i.kind}:${i.source}:${i.name}`}
              className="flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              <Chip tone={OUTCOME[i.outcome].tone}>{OUTCOME[i.outcome].words}</Chip>
              <span className="text-ui text-ink">{`${i.kind === "skill" ? "Skill" : "Memory"} ${i.name}`}</span>
              <span className="min-w-0 truncate text-micro text-ink-subtle" title={i.source}>
                {i.source}
              </span>
              {i.reason ? <span className="w-full text-micro text-ink-muted">{i.reason}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Sync skills and memory from harnesses (memory-and-skills.md section 10): what is read, from which harnesses, and
 * Import now with the summary of what it found.
 */
export function HarnessSyncSettings() {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const sync = useTool("harnesses.sync.get", {}, { space: space.id });
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("harnesses.sync.get", space.id) });
  const set = useToolMutation("harnesses.sync.set", { space: space.id, onSuccess: refresh });
  const run = useToolMutation("harnesses.sync.run", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool"] }),
  });
  const mayChange = can("harnesses.sync.set");
  return (
    <Group
      title="Sync from harnesses"
      note="Bring skills and memory that Claude Code, Codex, Pi and others keep in their own folders into this space, so every job can use them. Their own files are only read, never changed."
    >
      <Loaded
        query={sync}
        label="Loading harness sync"
        skeleton={<SettingsSkeleton label="Loading harness sync" rows={3} />}
      >
        {(d) => {
          const s = d.settings;
          const on = (s.skills || s.memory) && s.harnesses.length > 0;
          const disabled = !mayChange || set.isPending;
          return (
            <div className="flex flex-col gap-3">
              <SettingsList label="Harness sync">
                <SettingRow
                  label="Skills"
                  hint="Each harness's skill folders, yours and the project's, into the space's skills. Different skills of the same name are both kept, with a conflict suffix."
                >
                  <Switch
                    label="Sync skills from harnesses"
                    checked={s.skills}
                    disabled={disabled}
                    onCheckedChange={(skills) => set.mutate({ skills })}
                  />
                </SettingRow>
                <SettingRow
                  label="Memory"
                  hint="Shareable facts from harness memory and instruction files. Private files require shareable: true in frontmatter. Duplicates and secrets are left out."
                >
                  <Switch
                    label="Sync memory from harnesses"
                    checked={s.memory}
                    disabled={disabled}
                    onCheckedChange={(memory) => set.mutate({ memory })}
                  />
                </SettingRow>
                <SettingRow
                  label="Project instruction files"
                  hint="Also read CLAUDE.md and AGENTS.md in working folders as memory. They are usually docs for the repository."
                >
                  <Switch
                    label="Sync project instruction files"
                    checked={s.projectInstructions}
                    disabled={disabled || !s.memory}
                    onCheckedChange={(projectInstructions) => set.mutate({ projectInstructions })}
                  />
                </SettingRow>
                <SettingRow label="Harnesses" hint="Which harnesses' folders are read." align="top">
                  <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                    <legend className="sr-only">Harnesses to sync from</legend>
                    {d.locations.map((l) => (
                      <Check
                        key={l.harness}
                        label={l.label}
                        hint={[...l.skills.slice(0, 2), ...l.memory.slice(0, 1)].join(", ")}
                        checked={s.harnesses.includes(l.harness)}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          set.mutate({
                            harnesses: checked
                              ? [...s.harnesses, l.harness]
                              : s.harnesses.filter((h) => h !== l.harness),
                          })
                        }
                      />
                    ))}
                  </fieldset>
                </SettingRow>
                <SettingRow
                  label="Import now"
                  hint={
                    on
                      ? "Reads your harness folders once. It also runs by itself as each job's turn starts and ends."
                      : "Turn on skills or memory first."
                  }
                >
                  <Button
                    size="sm"
                    variant="neutral"
                    disabled={!on || run.isPending || !can("harnesses.sync.run")}
                    onClick={() => run.mutate({})}
                  >
                    {run.isPending ? "Importing" : "Import now"}
                  </Button>
                </SettingRow>
              </SettingsList>
              {d.lastReport ? (
                <SettingsList label="Last sync">
                  <SyncSummary report={d.lastReport} />
                </SettingsList>
              ) : (
                <p className="m-0 text-ui text-ink-muted">
                  {on ? "On. Waiting for the first sync." : "Sync is off."}
                </p>
              )}
              <Outcome error={set.error ?? run.error} />
            </div>
          );
        }}
      </Loaded>
    </Group>
  );
}
