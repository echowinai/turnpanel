import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { formatDate } from "../design/format";
import { IconField } from "../design/IconField";
import {
  FormDialog,
  Group,
  Labeled,
  Loaded,
  Outcome,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { GithubAccountSelection } from "../integrations/GithubIntegration";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { MigrationRows, MigrationWarnings } from "./Migrate";

/** The name field and the icon picker line up: one width for the controls on the right. */
const RIGHT_WIDTH = "w-full sm:w-[22rem]";

function GeneralForm({ description }: { description: string | null }) {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const ids = useId();
  const update = useToolMutation("spaces.update", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }),
  });
  const save = useToolMutation("space.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool", "space.settings.get"] }),
  });
  const [name, setName] = useState(space.name);
  const [icon, setIcon] = useState(space.icon ?? "");
  const [text, setText] = useState(description ?? "");
  const mayEdit = can("spaces.update") && can("space.settings.set");
  const nameChanged = name.trim() !== space.name || icon.trim() !== (space.icon ?? "");
  const textChanged = text.trim() !== (description ?? "");
  const dirty = nameChanged || textChanged;
  const pending = update.isPending || save.isPending;
  const nameError = name.trim() ? null : "Give the space a name.";
  const wrote = (update.isSuccess || save.isSuccess) && !dirty;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (nameError || !dirty) return;
        if (nameChanged) update.mutate({ name: name.trim(), icon: icon.trim() || null });
        if (textChanged) save.mutate({ description: text.trim() || null });
      }}
    >
      <SettingsList label="Name and icon">
        <SettingRow
          label="Name"
          hint={nameError ?? "Shown in the rail and on every page."}
          htmlFor={`${ids}name`}
        >
          <input
            id={`${ids}name`}
            className={`${field} !bg-sheet ${RIGHT_WIDTH}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            readOnly={!mayEdit}
            maxLength={80}
            aria-invalid={nameError ? true : undefined}
          />
        </SettingRow>
        <SettingRow label="Icon" hint="One emoji or letter." htmlFor={`${ids}icon`} align="top">
          <IconField
            id={`${ids}icon`}
            value={icon}
            onChange={setIcon}
            onPick={(emoji) => update.mutate({ icon: emoji || null })}
            readOnly={!mayEdit}
            className={RIGHT_WIDTH}
          />
        </SettingRow>
      </SettingsList>
      <Labeled label="Description" hint="What the space is for. Agents and members both read it.">
        <textarea
          className={`${field} min-h-24 py-2`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          readOnly={!mayEdit}
          maxLength={2000}
        />
      </Labeled>
      {mayEdit ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={!dirty || pending || !!nameError}>
            Save
          </Button>
          {dirty ? (
            <Button
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setName(space.name);
                setIcon(space.icon ?? "");
                setText(description ?? "");
              }}
            >
              Discard
            </Button>
          ) : null}
        </div>
      ) : null}
      <Outcome
        error={update.error ?? save.error}
        done={dirty ? "Unsaved changes." : wrote ? "Saved." : undefined}
      />
    </form>
  );
}

type Settings = ToolOutput<"space.settings.get">;

/**
 * Where this space came from or went to by a migration (space-migration.md section 6): "Migrated from Alpha on
 * 1 Nov 2026" with its report, and in the old space "Migrated to Beta" while that space exists.
 */
function Migration({ from, to }: { from: Settings["migratedFrom"]; to: Settings["migratedTo"] }) {
  const [report, setReport] = useState(false);
  if (!from && !to) return null;
  return (
    <Group title="Migration">
      <SettingsList label="Migration">
        {from ? (
          <SettingRow
            label={`Migrated from ${from.name} on ${formatDate(from.at)}`}
            hint="What came along and what stayed behind."
          >
            <Button size="sm" className="!bg-sheet" onClick={() => setReport(true)}>
              Show the report
            </Button>
          </SettingRow>
        ) : null}
        {to ? (
          <SettingRow label={`Migrated to ${to.name}`}>
            <Link to={spacePath(to.spaceId)} className={`${buttonLinkClass("neutral", "sm")} !bg-sheet`}>
              Open {to.name}
            </Link>
          </SettingRow>
        ) : null}
      </SettingsList>
      {from ? (
        <FormDialog open={report} onOpenChange={setReport} title={`Migrated from ${from.name}`} wide>
          <div className="flex flex-col gap-4">
            <MigrationRows title="Came along" rows={from.report.comesAlong} />
            <MigrationRows title="Stayed behind" rows={from.report.staysBehind} />
            <MigrationWarnings warnings={from.report.warnings} />
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setReport(false)}>
                Close
              </Button>
            </div>
          </div>
        </FormDialog>
      ) : null}
    </Group>
  );
}

export function GeneralSettings() {
  const space = useSpace();
  const settings = useTool("space.settings.get", {}, { space: space.id });
  return (
    <>
      <Group title="Basics">
        <Loaded
          query={settings}
          label="Loading the space"
          skeleton={<SettingsSkeleton label="Loading the space" rows={2} />}
        >
          {(d) => <GeneralForm description={d.description} />}
        </Loaded>
      </Group>
      <Group title="GitHub">
        <GithubAccountSelection />
      </Group>
      <Group title="Instruction files">
        <SettingsList>
          <SettingRow
            label="AGENTS.md, SOUL.md, USER.md, HEARTBEAT.md"
            hint="Read by every job. Edit them in Files."
          >
            <Link
              to={`/spaces/${space.id}/files`}
              className={`${buttonLinkClass("neutral", "sm")} !bg-sheet`}
            >
              Open files
            </Link>
          </SettingRow>
        </SettingsList>
      </Group>
      {settings.data ? <Migration from={settings.data.migratedFrom} to={settings.data.migratedTo} /> : null}
    </>
  );
}
