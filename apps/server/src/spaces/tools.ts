import {
  ApiError,
  type ImageRelease,
  isWorkspaceAdmin,
  type Principal,
  runsOnHost,
  type Space,
  type SpaceVmStatus,
  spaceTools,
  type WorkspaceRole,
} from "@turnpanel/api";
import type { Broker } from "../broker/broker.js";
import type { ToolRegistry } from "../registry/registry.js";
import {
  checkResources,
  hostReserveMiB,
  isCapped,
  limitsOf,
  type NodeCapacity,
  PRESET_LABELS,
  presets,
  type ResourceChoice,
  resolveResources,
} from "./resources.js";
import { defaultResources, type SpaceRecord, type SpaceStore } from "./space-store.js";

/** What the spaces tools need from the runtime side (the space manager implements it). */
export interface SpaceLifecycle {
  status(spaceId: string): SpaceVmStatus;
  /**
   * Create disks and start the VM of a new or restored space. With `waitForBaseImage`, a space the node has no base
   * image for yet is left to start once one is downloaded instead of failing.
   */
  bringUp(space: SpaceRecord, opts?: { waitForBaseImage?: boolean }): Promise<void>;
  /** Whether a space waits for the base image it runs on to download, and starts by itself once it is here. */
  waitingForImage?(spaceId: string): boolean;
  /** Stop the VM, interrupting running turns first (jobs.md §6). */
  takeDown(space: SpaceRecord, reason: "archive" | "remove" | "stop"): Promise<void>;
  /** Seconds the VM has been up; null when it isn't running. */
  uptimeSeconds?(spaceId: string): number | null;
  restart(space: SpaceRecord, reason: "resources" | "admin" | "folders" | "image_update"): Promise<void>;
}

export interface SpacesToolsDeps {
  store: SpaceStore;
  broker: Broker;
  lifecycle: SpaceLifecycle;
  remoteStatuses?(nodeId: string, ids: string[]): Promise<Map<string, SpaceVmStatus>>;
  localNodeId: string;
  nodeName(nodeId: string): string;
  /** Whether the node can run a regular space in this sandbox (space-runtime.md §9). */
  canRun(nodeId: string, sandbox: "vm" | "container"): boolean;
  /** Whether the node can give a space's VM its GPU (space-runtime.md section 4). */
  canUseGpu(nodeId: string): boolean;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  /** The newest base image on this node, so the Runtime page can say an update exists. */
  latestImageVersion?(): string | null;
  /** That image's release metadata (a security flag, "what's new"), when the node read its manifest. */
  latestImageRelease?(): ImageRelease | null;
  /** Called after a person's access to a space changed (`spaceId`), so streams and notifications follow. */
  accessChanged?(personId: string, spaceId?: string): void;
  /** The unfinished migration making a space, for its "Migrating" chip (space-migration.md §6). */
  migrationOf?(spaceId: string): { migrationId: string; state: string; step: string | null } | null;
  /** What a node's machine has, for presets and limits (space-runtime.md section 4); null when unknown here. */
  capacity?(nodeId: string): NodeCapacity | null;
  /** False when the deployment closes the host (`host_access`): no local space can be made. Absent is open. */
  hostAccess?(): boolean;
}

/** Whether a request names any resources, so it is checked against the node (the default never is). */
const choosesResources = (c: ResourceChoice): boolean =>
  [c.preset, c.cpu, c.memoryGb, c.diskGb, c.vcpus, c.memoryMiB, c.diskGiB].some((v) => v !== undefined);

/** Whether a choice names a CPU or memory size (a preset names both), which caps a container. */
const choosesSize = (c: ResourceChoice): boolean =>
  [c.preset, c.cpu, c.memoryGb, c.vcpus, c.memoryMiB].some((v) => v !== undefined);

/**
 * The runtime a new space gets when its creator names none: a container where the node can run one, else a VM, and
 * a VM when it asks for the GPU, which only a VM is given (space-runtime.md §9.1, decided 2026-11-03).
 * `spaces.create` and `space.migrate` both use it.
 */
export function defaultRuntime(
  canRun: (nodeId: string, sandbox: "vm" | "container") => boolean,
  nodeId: string,
  gpu?: boolean,
): "vm" | "container" {
  return !gpu && canRun(nodeId, "container") ? "container" : "vm";
}

export function registerSpaceTools(registry: ToolRegistry, deps: SpacesToolsDeps): void {
  const { store, broker, lifecycle } = deps;

  const view = (space: SpaceRecord, principal: Principal): Space | undefined => {
    const role = broker.spaceViewRole(principal, space.id);
    if (!role) return undefined;
    if (principal.spaces !== "all" && !principal.spaces.includes(space.id)) return undefined;
    return {
      ...space,
      homeNodeName: deps.nodeName(space.homeNodeId),
      createdBy: space.createdBy ?? "system",
      role,
      status: lifecycle.status(space.id),
      uptimeSeconds: lifecycle.uptimeSeconds?.(space.id) ?? null,
      latestImageVersion: space.kind === "regular" ? (deps.latestImageVersion?.() ?? null) : null,
      latestImageRelease: space.kind === "regular" ? (deps.latestImageRelease?.() ?? null) : null,
      migration: deps.migrationOf?.(space.id) ?? null,
      ...(lifecycle.waitingForImage?.(space.id) ? { waitingForImage: true } : {}),
    };
  };

  const mustView = (
    spaceId: string | undefined,
    principal: Principal,
  ): { record: SpaceRecord; space: Space } => {
    const record = spaceId ? store.get(spaceId) : undefined;
    const space = record && view(record, principal);
    if (!record || !space)
      throw new ApiError("not_found", "That space doesn't exist, or you aren't a member of it.");
    return { record, space };
  };

  registry.implement(spaceTools.spacesList, async (input, ctx) => {
    const items = store
      .all({ includeArchived: input.includeArchived })
      // A Director space is reached as Director (/director), never as a space in lists (director.md §2).
      .filter((s) => s.kind !== "director")
      .map((s) => view(s, ctx.principal))
      .filter((s): s is Space => Boolean(s));
    const remote = deps.remoteStatuses;
    if (remote) {
      const groups = new Map<string, Space[]>();
      for (const item of items) {
        if (item.homeNodeId === deps.localNodeId || item.archivedAt) continue;
        const group = groups.get(item.homeNodeId) ?? [];
        group.push(item);
        groups.set(item.homeNodeId, group);
      }
      // A missing peer must not prevent access to the rest of the directory.
      await Promise.all(
        [...groups].map(async ([nodeId, group]) => {
          const statuses = await remote(
            nodeId,
            group.map((s) => s.id),
          ).catch(() => undefined);
          for (const item of group) item.status = statuses?.get(item.id) ?? "unavailable";
        }),
      );
    }
    return { items };
  });

  registry.implement(spaceTools.spacesGet, (_input, ctx) => mustView(ctx.spaceId, ctx.principal).space);

  /** The node's default for a new space: sized from its memory where known (space-runtime.md section 4). */
  const standardOf = (host: NodeCapacity | null, sandbox: "vm" | "container" = "vm") =>
    host ? defaultResources(host.memoryMiB * 2 ** 20, sandbox) : defaultResources(undefined, sandbox);

  registry.implement(spaceTools.spacesCapacity, (input) => {
    const nodeId = input.nodeId ?? deps.localNodeId;
    const host = deps.capacity?.(nodeId) ?? null;
    const resized = input.spaceId ? store.get(input.spaceId) : undefined;
    const sandbox =
      resized?.kind === "regular"
        ? resized.sandbox
        : (input.sandbox ?? defaultRuntime((n, s) => deps.canRun(n, s), nodeId));
    const others = store
      .all({ includeArchived: false })
      .filter((s) => s.kind === "regular" && s.homeNodeId === nodeId && s.id !== input.spaceId);
    // An uncapped container takes CPU only while busy and holds no memory; a capped one holds none either.
    const capped = others.filter((s) => isCapped(s.resources));
    const given = {
      spaces: others.length,
      vcpus: capped.reduce((n, s) => n + s.resources.vcpus, 0),
      memoryMiB: capped
        .filter((s) => s.sandbox !== "container")
        .reduce((n, s) => n + s.resources.memoryMiB, 0),
    };
    const table = presets(standardOf(host, sandbox));
    return {
      nodeId,
      nodeName: deps.nodeName(nodeId),
      sandbox,
      presets: (["small", "standard", "large"] as const).map((id) => ({
        id,
        label: PRESET_LABELS[id],
        ...table[id],
      })),
      host: host
        ? {
            cpus: host.cpus,
            memoryMiB: Math.floor(host.memoryMiB),
            diskTotalGiB: Math.floor(host.diskTotalGiB),
            diskFreeGiB: Math.floor(host.diskFreeGiB),
            reservedMiB: hostReserveMiB(host.memoryMiB),
          }
        : null,
      given,
      // vCPUs are shared time, over-committed up to twice the cores; memory is held.
      free: host
        ? {
            vcpus: Math.max(0, host.cpus * 2 - given.vcpus),
            memoryMiB: Math.max(
              0,
              Math.floor(host.memoryMiB) - hostReserveMiB(host.memoryMiB) - given.memoryMiB,
            ),
          }
        : null,
      limits: host ? limitsOf(host, sandbox) : null,
    };
  });

  registry.implement(spaceTools.spacesCreate, async (input, ctx) => {
    const homeNodeId = input.nodeId ?? deps.localNodeId;
    const runtime =
      input.runtime ?? defaultRuntime((n, s) => deps.canRun(n, s), homeNodeId, input.resources?.gpu);
    const local = runtime === "host";
    const hostOpen = deps.hostAccess?.() !== false;
    if (local && !hostOpen) {
      throw new ApiError(
        "forbidden",
        "This computer runs every space in a sandbox, so a local space can't be made here. Make a container space instead.",
      );
    }
    if (local && input.hostRisksAccepted !== true) {
      throw new ApiError(
        "invalid_input",
        "A local space runs directly on the computer, with no sandbox: its jobs can read and change anything this computer's user account can. Confirm that you understand (hostRisksAccepted) to create one.",
      );
    }
    // The access class already needs a workspace admin; a local space says so in its own words too.
    const wsRole = deps.workspaceRole(ctx.principal.personId as string);
    if (local && !(wsRole && isWorkspaceAdmin(wsRole))) {
      throw new ApiError("forbidden", "Only organization admins can create a local space.");
    }
    const container = runtime === "container";
    if (container && !deps.canRun(homeNodeId, "container")) {
      throw new ApiError(
        "conflict",
        `${deps.nodeName(homeNodeId)} can't run container spaces. They need a Linux node whose Machine page says containers are available.`,
      );
    }
    if (!local && !container && !deps.canRun(homeNodeId, "vm")) {
      throw new ApiError(
        "conflict",
        deps.canRun(homeNodeId, "container")
          ? `${deps.nodeName(homeNodeId)} can't run space VMs, but it can run containers. Make a container space, or choose a node that can run VMs.`
          : hostOpen
            ? `${deps.nodeName(homeNodeId)} can't run space VMs. Choose a node that can, from Resources, or make a local space that runs on this computer without a sandbox.`
            : `${deps.nodeName(homeNodeId)} can't run space VMs or containers, and spaces here must run in a sandbox. Choose a node that can.`,
      );
    }
    if (input.resources?.gpu && (local || container || !deps.canUseGpu(homeNodeId))) {
      throw new ApiError(
        "conflict",
        local
          ? "A local space runs on the host and uses its GPU directly; only a VM is given one."
          : container
            ? "A container space has no GPU: only a VM is given one."
            : `${deps.nodeName(homeNodeId)} can't give its GPU to space VMs: its libkrun was built without the GPU device.`,
      );
    }
    const { preset, cpu, memoryGb, diskGb } = input;
    const choice: ResourceChoice = { ...input.resources, preset, cpu, memoryGb, diskGb };
    if (local && choosesResources(choice))
      throw new ApiError(
        "invalid_input",
        "A local space runs on the computer itself and uses its resources directly, so it takes no CPU, memory or disk.",
      );
    const host = deps.capacity?.(homeNodeId) ?? null;
    const sandbox = container ? "container" : "vm";
    const standard = standardOf(host, sandbox);
    // A container made without a CPU or memory size is uncapped (space-runtime.md section 4, decided 2026-11-14).
    const uncapped =
      container &&
      input.resources?.capped !== true &&
      (input.resources?.capped === false || !choosesSize(choice));
    if (input.resources?.capped === false && !container)
      throw new ApiError(
        "invalid_input",
        "Only a container can be uncapped: a VM is always given its CPU and memory.",
      );
    const { capped: _capped, ...sized } = resolveResources(standard, standard, choice);
    const resources = {
      ...sized,
      ...(input.resources?.gpu !== undefined ? { gpu: input.resources.gpu } : {}),
      ...(uncapped ? { capped: false } : {}),
    };
    if (host && choosesResources(choice)) checkResources(resources, host, deps.nodeName(homeNodeId), sandbox);
    const record = store.create({
      ...(ctx.onSpaceCreated ? { onSpaceCreated: ctx.onSpaceCreated } : {}),
      name: input.name,
      icon: input.icon,
      homeNodeId,
      createdBy: ctx.principal.personId as string,
      resources,
      networkPolicy: input.networkPolicy ?? { mode: "open", extraPorts: [] },
      kind: local ? "local" : "regular",
      sandbox: container ? "container" : "vm",
    });
    ctx.audit({
      action: "space.created",
      outcome: "success",
      target: { type: "space", id: record.id, name: record.name },
      details: { kind: record.kind, ...(record.kind === "regular" ? { sandbox: record.sandbox } : {}) },
    });
    await lifecycle.bringUp(record, { waitForBaseImage: true });
    return mustView(record.id, ctx.principal).space;
  });

  registry.implement(spaceTools.spacesUpdate, (input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (runsOnHost(record) && input.networkPolicy) {
      throw new ApiError(
        "conflict",
        `${record.kind === "super" ? record.name : "A local space"} runs on the host, so it has no network policy of its own: it reaches what this computer reaches.`,
      );
    }
    const updated = store.update(record.id, input);
    const target = { type: "space", id: record.id, name: updated.name };
    ctx.audit({ action: "space.updated", outcome: "success", target });
    if (input.networkPolicy)
      ctx.audit({
        action: "space.network_policy_changed",
        outcome: "success",
        target,
        details: { mode: input.networkPolicy.mode },
      });
    return mustView(record.id, ctx.principal).space;
  });

  registry.implement(spaceTools.spacesArchive, async (input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (record.kind === "super") throw new ApiError("conflict", "Computer can't be archived.");
    if (record.kind === "director")
      throw new ApiError(
        "conflict",
        "A Director space can't be archived. Turn Director off in Settings, Director instead.",
      );
    if (input.restore) {
      const restored = store.setArchived(record.id, false);
      await lifecycle.bringUp(restored);
    } else {
      await lifecycle.takeDown(record, "archive");
      store.setArchived(record.id, true);
    }
    ctx.audit({
      action: "space.archived",
      outcome: "success",
      target: { type: "space", id: record.id, name: record.name },
      details: { restore: input.restore },
    });
    return mustView(record.id, ctx.principal).space;
  });

  registry.implement(spaceTools.spaceMembersList, (_input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    return { items: store.members(record.id) };
  });

  registry.implement(spaceTools.spaceMembersSet, (input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (record.kind === "super")
      throw new ApiError("conflict", "Computer spaces have no members: organization admins reach them.");
    if (record.kind === "director")
      throw new ApiError("conflict", "A Director space has no members: it is its person's alone.");
    const wsRole = deps.workspaceRole(input.personId);
    // A local space's jobs run as the computer's user account, so only workspace admins may be in one.
    if (record.kind === "local" && input.role !== null && !(wsRole && isWorkspaceAdmin(wsRole))) {
      throw new ApiError(
        "forbidden",
        "Only organization admins can be in a local space: its jobs run directly on the computer, as its user account. Make the person an organization admin first, or use a regular space.",
      );
    }
    if (input.role === null && wsRole && isWorkspaceAdmin(wsRole)) {
      // Workspace admins administer every space anyway; removing the row would only confuse.
      throw new ApiError(
        "conflict",
        "Organization admins are admins of every space. Change their organization role instead.",
      );
    }
    store.setMember(record.id, input.personId, input.role, ctx.principal.personId as string);
    ctx.audit({
      action: input.role === null ? "space.member_removed" : "space.member_added",
      outcome: "success",
      target: { type: "person", id: input.personId, space: record.id },
      details: input.role ? { role: input.role } : undefined,
    });
    deps.accessChanged?.(input.personId, ctx.spaceId);
    return { ok: true as const };
  });

  registry.implement(spaceTools.spaceResourcesSet, async (input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (runsOnHost(record))
      throw new ApiError("conflict", "This space runs on the host and uses its resources directly.");
    if (input.gpu && record.sandbox === "container")
      throw new ApiError("conflict", "A container space has no GPU: only a VM is given one.");
    // What the space has now: its own choice, else the default (on where the node can give it).
    const hasGpu =
      record.sandbox === "container" ? false : (record.resources.gpu ?? deps.canUseGpu(record.homeNodeId));
    if (input.gpu !== undefined && input.gpu !== hasGpu) {
      // The GPU reaches the host's graphics driver through virglrenderer, so it widens what a space can reach.
      const wsRole = deps.workspaceRole(ctx.principal.personId as string);
      if (!(wsRole && isWorkspaceAdmin(wsRole)))
        throw new ApiError("forbidden", "Only organization admins can give a space the GPU.");
      if (input.gpu && !deps.canUseGpu(record.homeNodeId))
        throw new ApiError(
          "conflict",
          `${deps.nodeName(record.homeNodeId)} can't give its GPU to space VMs: its libkrun was built without the GPU device.`,
        );
    }
    const { preset, cpu, memoryGb, diskGb, gpu, capped, ...stored } = input;
    if (capped === false && record.sandbox !== "container")
      throw new ApiError(
        "invalid_input",
        "Only a container can be uncapped: a VM is always given its CPU and memory.",
      );
    const host = deps.capacity?.(record.homeNodeId) ?? null;
    const choice = { ...stored, preset, cpu, memoryGb, diskGb };
    const { capped: _was, ...resolved } = resolveResources(
      record.resources,
      standardOf(host, record.sandbox),
      choice,
    );
    // A size caps a container; `capped: false` uncaps it (its size is kept for when it is capped again).
    const uncapped =
      record.sandbox === "container" &&
      capped !== true &&
      (capped === false || (!isCapped(record.resources) && !choosesSize(choice)));
    const next = {
      ...resolved,
      ...(gpu !== undefined ? { gpu } : {}),
      ...(uncapped ? { capped: false } : {}),
    };
    // The data disk grows at the next start and can't shrink (space-runtime.md section 4).
    if (next.diskGiB < record.resources.diskGiB)
      throw new ApiError(
        "invalid_input",
        `The disk is ${record.resources.diskGiB} GB and can grow but not shrink. Pick ${record.resources.diskGiB} GB or more.`,
      );
    // Only what grows is checked, so a space sized before the machine changed can still change the rest. Capping an
    // uncapped container checks the size it gets.
    const wasCapped = isCapped(record.resources);
    if (host)
      checkResources(
        {
          vcpus: !wasCapped || next.vcpus > record.resources.vcpus ? next.vcpus : 1,
          memoryMiB: !wasCapped || next.memoryMiB > record.resources.memoryMiB ? next.memoryMiB : 1024,
          diskGiB: next.diskGiB > record.resources.diskGiB ? next.diskGiB : 1,
          ...(uncapped ? { capped: false } : {}),
        },
        host,
        deps.nodeName(record.homeNodeId),
        record.sandbox,
      );
    const updated = store.update(record.id, { resources: next });
    ctx.audit({
      action: "space.resources_changed",
      outcome: "success",
      target: { type: "space", id: record.id, name: record.name },
      details: { ...updated.resources },
    });
    await lifecycle.restart(updated, "resources");
    return mustView(record.id, ctx.principal).space;
  });

  registry.implement(spaceTools.spaceRestart, async (_input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    await lifecycle.restart(record, "admin");
    return { ok: true as const };
  });

  registry.implement(spaceTools.spaceStop, async (_input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (runsOnHost(record))
      throw new ApiError("conflict", "This space runs on the host and has no VM to stop.");
    await lifecycle.takeDown(record, "stop");
    ctx.audit({
      action: "space.stopped",
      outcome: "success",
      target: { type: "space", id: record.id, name: record.name },
    });
    return { ok: true as const };
  });

  registry.implement(spaceTools.spaceStart, async (_input, ctx) => {
    const { record } = mustView(ctx.spaceId, ctx.principal);
    if (runsOnHost(record))
      throw new ApiError("conflict", "This space runs on the host and has no VM to start.");
    if (lifecycle.status(record.id) !== "running") {
      await lifecycle.bringUp(record);
      if (lifecycle.waitingForImage?.(record.id)) return { ok: true as const, waitingForImage: true };
      ctx.audit({
        action: "space.started",
        outcome: "success",
        target: { type: "space", id: record.id, name: record.name },
      });
    }
    return { ok: true as const };
  });
}
