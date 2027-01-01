import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useApi, useStreamTopic, useTool, useToolMutation } from "../../api/hooks";
import type { ToolOutput } from "../../api/tools";
import { Button, field } from "../../design/button";
import { formatBytes } from "../../design/format";
import { Labeled, Loaded, Meter, Outcome } from "../../design/kit";
import { OutcomeBlock, Rise, StepFooter, StepHeading } from "../../design/onboarding";
import { useSetup } from "../context";

const ENCRYPTION_WORDS = {
  on: "Disk encryption is on.",
  off: "Disk encryption is off.",
  unknown: "TurnPanel can't tell whether the disk is encrypted.",
} as const;

type Machine = ToolOutput<"machine.get">;

function Reading({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-4">
      <dt className="text-ui text-ink-subtle sm:w-36 sm:shrink-0">{label}</dt>
      <dd className="text-body">{children}</dd>
    </div>
  );
}

/** The name bootstrap gives a computer before anyone names it (nodes/bootstrap.ts). */
const UNNAMED = "Computer";

/** A first name's computer, as TurnPanel Cloud's wizard suggests (its cloud.ts), or "My computer". */
export const defaultComputerName = (fullName: string | null | undefined): string => {
  const first = (fullName ?? "").trim().split(/\s+/)[0] ?? "";
  return first ? `${first}'s computer` : "My computer";
};

/**
 * What this machine can do, as measured: VMs, memory, GPU, disk, encryption, and the base image with its download.
 * It also names the computer (this node's super space, "Computer" until named; decided 2026-11-12), which is how it
 * shows in the rail and wherever TurnPanel says what runs on the host.
 */
export function MachinePage() {
  const client = useQueryClient();
  const api = useApi();
  const { advance, back, me } = useSetup();
  const spaces = useTool("spaces.list", {});
  const computer = spaces.data?.items.find((s) => s.kind === "super");
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Seeded once: the name it has, or a suggestion while it is still the default.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !computer) return;
    seeded.current = true;
    setName(computer.name === UNNAMED ? defaultComputerName(me?.name) : computer.name);
  }, [computer, me?.name]);
  const next = async () => {
    const wanted = name.trim();
    if (computer && wanted !== computer.name) {
      if (!wanted) {
        setNameError("Give the computer a name.");
        return;
      }
      setSaving(true);
      try {
        await api.callTool("spaces.update", { name: wanted }, { space: computer.id });
        void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      } catch (e) {
        setNameError(e instanceof Error ? e.message : "The name wasn't saved. Try again.");
        return;
      } finally {
        setSaving(false);
      }
    }
    advance("machine", "done");
  };
  const machine = useTool("machine.get", {});
  const refresh = () => void client.invalidateQueries({ queryKey: ["tool", "machine.get"] });
  const download = useToolMutation("baseImage.download", { onSuccess: refresh });
  // Progress arrives as events; each one re-reads the machine so the figures shown are the server's own.
  useStreamTopic("workspace:image", undefined, refresh);

  return (
    <>
      <StepHeading title="This machine" intro="What it can run, as TurnPanel measured it." />
      {computer ? (
        <Rise>
          <Labeled
            label="Name this computer"
            hint="How it shows in TurnPanel's sidebar. You can change it later in its settings."
            error={nameError}
          >
            <input
              name="computer-name"
              className={field}
              value={name}
              maxLength={80}
              required
              aria-invalid={nameError ? true : undefined}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(null);
              }}
            />
          </Labeled>
        </Rise>
      ) : null}
      <Loaded query={machine} label="Reading this machine" rows={3}>
        {(m) => {
          const d = m.baseImage.download;
          const busy = d.state === "downloading" || d.state === "verifying";
          // A Linux machine can run its spaces in containers when it can't run VMs (space-runtime.md section 9).
          const sandboxed = Boolean(m.containerNode) || m.vms.available || m.containers?.available === true;
          const linux = m.platform === "linux";
          return (
            <>
              {sandboxed && m.diskEncryption.state === "on" ? null : (
                <Rise className="flex flex-col gap-3">
                  {sandboxed ? null : (
                    <OutcomeBlock tone="warning" title="This machine can't run sandboxes">
                      You can continue setup. For isolated jobs,{" "}
                      {linux
                        ? "check the requirements in Details or use a Linux host with container support"
                        : "pair this Mac with a Linux node"}
                      . Jobs on this computer can change your files.
                      <details>
                        <summary className="cursor-pointer">Details</summary>
                        {m.vms.reason}
                        {m.vms.howToFix ? <> {m.vms.howToFix}</> : null}
                        {linux && m.containers?.reason ? (
                          <>
                            {" "}
                            Containers can't run either: {m.containers.reason}
                            {m.containers.howToFix ? <> {m.containers.howToFix}</> : null}
                          </>
                        ) : null}
                      </details>
                    </OutcomeBlock>
                  )}
                  {m.diskEncryption.state !== "on" ? (
                    <OutcomeBlock tone="warning" title={ENCRYPTION_WORDS[m.diskEncryption.state]}>
                      Encryption helps protect your files if the computer is lost. You can continue setup.
                      <details>
                        <summary className="cursor-pointer">Details</summary>
                        {m.diskEncryption.howToEnable}
                      </details>
                    </OutcomeBlock>
                  ) : null}
                </Rise>
              )}
              <Rise>
                <dl className="flex flex-col gap-3 rounded-md bg-well p-4">
                  {m.containerNode ? (
                    <Reading label="Containers">Paired Linux node</Reading>
                  ) : !m.containers?.available ? (
                    <Reading label="Space VMs">{m.vms.available ? "Available" : "Not available"}</Reading>
                  ) : null}
                  {!m.containerNode && linux && m.containers ? (
                    <Reading label="Containers">
                      {m.containers?.available
                        ? m.containers.limits
                          ? "Available"
                          : "Available, without vCPU and memory limits"
                        : "Not available"}
                    </Reading>
                  ) : null}
                  <Reading label="Memory">
                    <span className="font-mono text-body">
                      {formatBytes(m.memory.totalMiB * 1024 * 1024)}
                    </span>
                  </Reading>
                  <Reading label="Processor">
                    <span className="font-mono text-body">{m.cpus} cores</span>
                  </Reading>
                  <Reading label="Graphics">{m.gpu.name ?? "No GPU found"}</Reading>
                  <Reading label="Disk">
                    <span className="font-mono text-body">
                      {m.disk.freeGiB} GB free of {m.disk.totalGiB} GB
                    </span>
                  </Reading>
                  <Reading label="Disk encryption">
                    {{ on: "On", off: "Off", unknown: "Unknown" }[m.diskEncryption.state]}
                  </Reading>
                </dl>
              </Rise>
              {sandboxed && !m.containerNode ? (
                <BaseImage machine={m} busy={busy} start={() => download.mutate({})} />
              ) : null}
              <Outcome error={download.error} />
              <StepFooter
                onBack={() => back("machine")}
                primary={
                  <Button variant="primary" disabled={busy || saving} onClick={() => void next()}>
                    {busy ? "Waiting for the download" : "Continue"}
                  </Button>
                }
              />
            </>
          );
        }}
      </Loaded>
    </>
  );
}

function BaseImage({ machine: m, busy, start }: { machine: Machine; busy: boolean; start: () => void }) {
  const d = m.baseImage.download;
  return (
    <Rise className="flex flex-col gap-3 rounded-md bg-well p-4">
      <h2 className="font-display text-h3 font-semibold">Base image</h2>
      {m.baseImage.current ? (
        <p className="text-body">
          <span className="font-mono text-body">{m.baseImage.current}</span> is on this machine, so new spaces
          can start.
        </p>
      ) : m.baseImage.downloadUnavailable ? (
        <p className="text-body text-ink-muted">{m.baseImage.downloadUnavailable}</p>
      ) : (
        <p className="text-body text-ink-muted">
          Every space boots from it. Spaces can't start until it is on this machine.
        </p>
      )}
      {busy ? (
        <div className="flex flex-col gap-2">
          <Meter
            label="Base image download"
            value={d.receivedBytes}
            max={d.totalBytes ?? Math.max(d.receivedBytes, 1)}
          />
          <p role="status" className="font-mono text-micro text-ink-muted">
            {d.state === "verifying"
              ? "Checking the signature and the hash."
              : `${formatBytes(d.receivedBytes)}${d.totalBytes ? ` of ${formatBytes(d.totalBytes)}` : ""} downloaded.`}
          </p>
        </div>
      ) : null}
      {d.state === "failed" && d.error ? (
        <OutcomeBlock tone="danger" title="The download stopped">
          {d.error}
        </OutcomeBlock>
      ) : null}
      {!m.baseImage.current && !m.baseImage.downloadUnavailable && !busy ? (
        <Button variant="tonal" className="self-start" onClick={start}>
          {d.state === "failed" ? "Try the download again" : "Download the base image"}
        </Button>
      ) : null}
    </Rise>
  );
}
