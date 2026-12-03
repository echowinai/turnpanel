import type { Job, Space } from "@turnpanel/api";
import type { Me } from "../auth/session";

/** Fictional data only. */
export const sam: Me = {
  id: "usr_01j0000000000000000000sam",
  name: "Sam Rivera",
  email: "sam@example.test",
  role: "member",
};
export const owner: Me = { ...sam, role: "owner" };

export function makeSpace(overrides: Partial<Space> & Pick<Space, "id" | "name">): Space {
  return {
    icon: null,
    kind: "regular",
    sandbox: "vm",
    homeNodeId: "node_01j0000000000000000000home",
    homeNodeName: "studio-mac",
    resources: { vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
    networkPolicy: { mode: "open", extraPorts: [] },
    imageVersion: null,
    createdAt: "2026-10-01T09:00:00.000Z",
    createdBy: sam.id,
    archivedAt: null,
    role: "member",
    status: "running",
    ...overrides,
  };
}

export const marketing = makeSpace({ id: "spc_marketing", name: "Marketing", icon: "M" });
export const fieldNotes = makeSpace({ id: "spc_fieldnotes", name: "Field notes", icon: "F" });
export const superSpace = makeSpace({ id: "spc_super", name: "Computer", kind: "super", icon: null });
export const labSpace = makeSpace({ id: "spc_lab", name: "Lab", kind: "local", icon: "L", role: "admin" });

export function makeJob(overrides: Partial<Job> & Pick<Job, "id" | "title">): Job {
  return {
    spaceId: marketing.id,
    harness: "pi",
    model: null,
    ownerId: sam.id,
    createdBy: { type: "person", id: sam.id },
    status: "idle",
    parentJobId: null,
    workdir: "/work",
    permissionMode: "ask",
    lastSeq: 0,
    archivedAt: null,
    createdAt: "2026-10-20T09:00:00.000Z",
    updatedAt: "2026-10-20T09:00:00.000Z",
    ...overrides,
  };
}
