import { useQueryClient } from "@tanstack/react-query";
import { settingsTools } from "@turnpanel/api";
import { type FormEvent, useRef, useState } from "react";
import { Link } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { pluralise } from "../design/format";
import { Group, Labeled, Outcome, SettingRow, SettingsList, Switch } from "../design/kit";
import { OrgLogo } from "../design/org-logo";
import { settingsPath } from "../spaces/workspace-pages";
import { ManagedNote, managedBy, type Settings, useSave, WithSettings } from "./settings-common";
import { TitleBarColourGroup } from "./TitleBarColour";

/**
 * The name a Personal instance has been given: empty while it has none. The server answers an unnamed directory
 * with "Organization" (nodes/bootstrap.ts), which on Personal isn't a name anyone chose.
 */
const personalName = (settings: Settings) => (settings.name === "Organization" ? "" : settings.name);

/**
 * Settings > Organization (screens.md section 7): its name, which invitations use, and the machines it runs on. On
 * Personal, which has no invitations, the same name is the instance's.
 */
export function NameGroup({ settings, personal = false }: { settings: Settings; personal?: boolean }) {
  const save = useSave();
  const saved = personal ? personalName(settings) : settings.name;
  const [name, setName] = useState(saved);
  const trimmed = name.trim();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({ name: trimmed });
  };
  return (
    <Group
      title="Name"
      note={
        personal
          ? "Shows above your spaces, in the title bar and in the window title."
          : "Invitations say Join and this name, and so does the email they come in."
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Labeled label={personal ? "Instance name" : "Organization name"}>
          <input
            className={field}
            value={name}
            maxLength={80}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </Labeled>
        <Button
          type="submit"
          variant="tonal"
          className="self-start"
          disabled={save.isPending || !trimmed || trimmed === saved}
        >
          {save.isPending ? "Saving" : "Save"}
        </Button>
      </form>
      <Outcome error={save.error} done={save.isSuccess ? "Saved." : undefined} />
    </Group>
  );
}

const LOGO_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("That file couldn't be read."));
    reader.readAsDataURL(file);
  });
}

/**
 * A WebP logo as a PNG, so the server can also draw it as the installed app's icon (screens.md section 7), which it
 * can't do from WebP. Null when the browser can't convert it or the PNG would be over the limit: the WebP is then
 * kept as it is, and the installed app keeps TurnPanel's icon.
 */
async function webpAsPng(file: File): Promise<File | null> {
  if (file.type !== "image/webp" || typeof createImageBitmap !== "function") return null;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob || blob.size > settingsTools.LOGO_MAX_BYTES) return null;
    return new File([blob], file.name.replace(/\.webp$/i, ".png"), { type: "image/png" });
  } catch {
    return null;
  }
}

/** The logo that shows beside the name in the space panel, on the sign-in and invitation pages and as the tab icon. */
export function LogoGroup({ settings, personal = false }: { settings: Settings; personal?: boolean }) {
  const client = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<Error | null>(null);
  const [done, setDone] = useState<string | undefined>();
  const save = useToolMutation("settings.setLogo", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "settings.get"] });
      void client.invalidateQueries({ queryKey: ["sign-in", "methods"] });
    },
  });
  const logo = settings.logoUrl;

  const pick = async (picked: File | undefined) => {
    if (!picked) return;
    setProblem(null);
    setDone(undefined);
    if (!LOGO_TYPES.includes(picked.type)) {
      setProblem(new Error("That file isn't a PNG, JPEG, WebP or SVG image."));
      return;
    }
    if (picked.size > settingsTools.LOGO_MAX_BYTES) {
      setProblem(
        new Error(
          `That logo is ${Math.ceil(picked.size / 1024)} KiB; the limit is ${settingsTools.LOGO_MAX_BYTES / 1024} KiB. Shrink the picture and try again.`,
        ),
      );
      return;
    }
    try {
      const image = await readAsDataUrl((await webpAsPng(picked)) ?? picked);
      save.mutate({ image }, { onSuccess: () => setDone("Logo saved."), onError: setProblem });
    } catch (e) {
      setProblem(e instanceof Error ? e : new Error("That file couldn't be read."));
    }
  };

  return (
    <Group
      title="Logo"
      note={
        personal
          ? "Shows beside the name above your spaces, as the browser tab's icon and as the icon of the app you install. PNG, JPEG, WebP or SVG, up to 512 KiB."
          : "Shows beside the name above your spaces, on the sign-in and invitation pages, as the browser tab's icon and as the icon of the app people install. PNG, JPEG, WebP or SVG, up to 512 KiB."
      }
    >
      <div className="flex items-center gap-4">
        <span
          data-testid="logo-preview"
          className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-[color-mix(in_oklab,var(--color-splash)_12%,var(--color-sheet))] font-display text-h2 font-semibold text-splash-ink"
        >
          {logo ? <OrgLogo url={logo} size={64} className="rounded-none" /> : null}
          {logo ? null : (
            <span aria-hidden="true">
              {(personal ? personalName(settings) : settings.name).trim().charAt(0).toUpperCase() ||
                (personal ? "T" : "O")}
            </span>
          )}
        </span>
        <input
          ref={file}
          type="file"
          accept={LOGO_TYPES.join(",")}
          className="sr-only"
          tabIndex={-1}
          aria-label="Choose a logo"
          onChange={(e) => {
            const picked = e.target.files?.[0];
            // Cleared so choosing the same file again still fires.
            e.target.value = "";
            void pick(picked);
          }}
        />
        <div className="flex flex-wrap gap-2">
          <Button variant="tonal" disabled={save.isPending} onClick={() => file.current?.click()}>
            {logo ? "Replace" : "Upload"}
          </Button>
          {logo ? (
            <Button
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                setProblem(null);
                save.mutate(
                  { image: null },
                  { onSuccess: () => setDone("Logo removed."), onError: setProblem },
                );
              }}
            >
              Remove
            </Button>
          ) : null}
        </div>
      </div>
      <Outcome error={problem} done={done} />
    </Group>
  );
}

function MachinesGroup() {
  const resources = useTool("resources.get", {});
  const count = resources.data?.nodes.length;
  return (
    <Group
      title="Machines"
      note="An organization runs on one machine or a whole cluster. Its people, spaces and settings are shared by all of them."
    >
      <p className="text-ui text-ink-muted">
        {count === undefined ? "Counting the machines." : `Runs on ${pluralise(count, "machine")}.`}{" "}
        <Link
          to={settingsPath("resources")}
          className="font-medium text-splash-ink underline underline-offset-2"
        >
          Resources and cluster
        </Link>
      </p>
    </Group>
  );
}

/** Whether any space may let jobs act without asking (Always allow, harnesses.md §7, ticket #133). */
function AlwaysAllowGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const locked = managedBy(settings, ["always_allow"]).length > 0;
  return (
    <Group
      title="Permission modes"
      note="Off, no job in any space may run commands and edit files without asking. Spaces can also turn it off for themselves."
    >
      <ManagedNote settings={settings} keys={["always_allow"]} />
      <SettingsList label="Permission modes">
        <SettingRow
          label="Allow Always allow"
          hint="Lets people choose Always allow for a job or as a space's starting mode."
        >
          <Switch
            label="Allow Always allow"
            checked={settings.alwaysAllow}
            disabled={locked || save.isPending}
            onCheckedChange={(alwaysAllow) => save.mutate({ alwaysAllow })}
          />
        </SettingRow>
      </SettingsList>
      <Outcome error={save.error} />
    </Group>
  );
}

/** Whether people may share a forwarded port on their local network (vm-networking.md section 5a, ticket #139). */
function LanSharingGroup({ settings }: { settings: Settings }) {
  const save = useSave();
  const locked = managedBy(settings, ["lan_sharing"]).length > 0;
  return (
    <Group
      title="Port forwarding"
      note="Off, forwarded ports listen on each person's own computer only, and ports already shared go back to it."
    >
      <ManagedNote settings={settings} keys={["lan_sharing"]} />
      <SettingsList label="Port forwarding">
        <SettingRow
          label="Allow sharing on the local network"
          hint="Lets people share a port they forward with other devices on their network, from the desktop app."
        >
          <Switch
            label="Allow sharing on the local network"
            checked={settings.lanSharing}
            disabled={locked || save.isPending}
            onCheckedChange={(lanSharing) => save.mutate({ lanSharing })}
          />
        </SettingRow>
      </SettingsList>
      <Outcome error={save.error} />
    </Group>
  );
}

/** Settings > Instance, Personal's Organization section: its name, logo and title bar colour (screens.md section 7). */
export function InstanceSection() {
  return (
    <WithSettings label="this instance">
      {(s) => (
        <div className="flex flex-col gap-6">
          <NameGroup settings={s} personal />
          <LogoGroup settings={s} personal />
          <TitleBarColourGroup settings={s} />
        </div>
      )}
    </WithSettings>
  );
}

export function OrganizationSection() {
  return (
    <div className="flex flex-col gap-6">
      <WithSettings label="the organization">
        {(s) => (
          <>
            <NameGroup settings={s} />
            <LogoGroup settings={s} />
            <TitleBarColourGroup settings={s} />
            <AlwaysAllowGroup settings={s} />
            <LanSharingGroup settings={s} />
          </>
        )}
      </WithSettings>
      <MachinesGroup />
    </div>
  );
}
