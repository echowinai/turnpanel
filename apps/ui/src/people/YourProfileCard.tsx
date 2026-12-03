import { useQueryClient } from "@tanstack/react-query";
import { workspaceTools } from "@turnpanel/api";
import { useEffect, useId, useRef, useState } from "react";
import { toolKey, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { PersonAvatar } from "../design/avatar";
import { Button, field } from "../design/button";
import { cropAvatarFile } from "./crop";

/**
 * Your name and photo, editable (v1's "Your profile"). The photo is cropped to a small square in the browser
 * before it is sent. The line under the controls keeps its height, so a save, an upload or a refusal changes
 * a line of text and nothing else.
 */
export function YourProfileCard({ image }: { image?: string | null | undefined }) {
  const me = useSession().data;
  const client = useQueryClient();
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(me?.name ?? "");
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [photo, setPhoto] = useState<string | null | undefined>(image ?? me?.image);
  const fromServer = image ?? me?.image;
  useEffect(() => setPhoto(fromServer), [fromServer]);
  useEffect(() => {
    if (me) setName(me.name);
  }, [me]);

  const update = useToolMutation("people.updateProfile", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["session"] });
      void client.invalidateQueries({ queryKey: toolKey("people.list", null) });
      void client.invalidateQueries({ queryKey: ["tool", "people.get"] });
    },
  });
  if (!me) return null;
  const busy = update.isPending;
  const trimmed = name.trim();
  const changed = trimmed.length > 0 && trimmed !== me.name;

  const say = (text: string, tone: "ok" | "error" = "ok") => setNotice({ tone, text });
  const fail = (e: Error) => say(e.message, "error");

  const pick = async (picked: File | undefined) => {
    if (!picked) return;
    setNotice(null);
    const cropped = await cropAvatarFile(picked);
    if (!cropped.ok) {
      say(
        cropped.reason === "too-large"
          ? "That photo is too detailed to keep. Try a simpler one."
          : "That file isn't a photo we can read. Use a PNG, JPEG or WebP.",
        "error",
      );
      return;
    }
    update.mutate(
      { image: cropped.dataUrl },
      {
        onSuccess: (p) => {
          setPhoto(p.image ?? null);
          say("Photo saved.");
        },
        onError: fail,
      },
    );
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3 rounded-md bg-well p-4 [&_.bg-well]:!bg-sheet"
    >
      <div>
        <h2 id={`${id}-title`} className="font-display text-h3 font-semibold">
          Your profile
        </h2>
        <p className="mt-1 max-w-[60ch] text-micro text-ink-subtle">
          Your name and photo show on your jobs, in the people list and beside your messages.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <PersonAvatar name={me.name || me.email || "You"} id={me.id} image={photo} size="lg" />
        <div className="flex min-w-0 grow basis-72 flex-col gap-2">
          <form
            className="flex min-w-0 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!changed) return;
              setNotice(null);
              update.mutate({ name: trimmed }, { onSuccess: () => say("Name saved."), onError: fail });
            }}
          >
            <label htmlFor={`${id}-name`} className="sr-only">
              Your name
            </label>
            <input
              id={`${id}-name`}
              className={`${field} grow`}
              type="text"
              autoComplete="name"
              maxLength={workspaceTools.PERSON_NAME_MAX_CHARS}
              value={name}
              disabled={busy}
              placeholder="Your name"
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" disabled={busy || !changed}>
              Save
            </Button>
          </form>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="sr-only"
              tabIndex={-1}
              aria-label="Choose a photo"
              data-testid="profile-photo-input"
              onChange={(e) => {
                const picked = e.target.files?.[0];
                // Cleared so choosing the same file again still fires.
                e.target.value = "";
                void pick(picked);
              }}
            />
            <Button disabled={busy} onClick={() => file.current?.click()}>
              {photo ? "Change photo" : "Add photo"}
            </Button>
            <Button
              variant="ghost"
              disabled={busy || !photo}
              className={photo ? "" : "invisible"}
              onClick={() => {
                setNotice(null);
                update.mutate(
                  { image: null },
                  {
                    onSuccess: () => {
                      setPhoto(null);
                      say("Photo removed.");
                    },
                    onError: fail,
                  },
                );
              }}
            >
              Remove photo
            </Button>
          </div>
        </div>
      </div>
      <p
        role={notice?.tone === "error" ? "alert" : "status"}
        className={`min-h-5 text-micro ${notice?.tone === "error" ? "text-error-ink" : "text-accent-deep"}`}
      >
        {notice?.text}
      </p>
    </section>
  );
}
