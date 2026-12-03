import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLayout } from "./layout.js";

const kinds: Record<string, "regular" | "super" | "local"> = {
  spc_box: "regular",
  spc_computer: "super",
  spc_lab: "local",
  spc_bench: "local",
};
const layout = createLayout({
  dataDir: "/srv/turnpanel",
  nodeId: "node_studio",
  isSuper: (id) => kinds[id] === "super",
  onHost: (id) => kinds[id] === "super" || kinds[id] === "local",
});

describe("the layout", () => {
  it("keeps a regular space's paths as the VM sees them", () => {
    expect(layout.dir("spc_box")).toBe(join("/srv/turnpanel", "spaces", "spc_box"));
    expect(layout.workdir("spc_box", "/work/report")).toBe("/work/report");
    expect(layout.home("spc_box", "m-ana")).toBe("/home/m-ana");
  });

  it("gives Computer the node's shared host folder", () => {
    const dir = join("/srv/turnpanel", "super", "node_studio");
    expect(layout.dir("spc_computer")).toBe(dir);
    expect(layout.workdir("spc_computer", "/work")).toBe(join(dir, "work"));
    expect(layout.home("spc_computer", "m-ana")).toBe(join(dir, "home", "m-ana"));
  });

  it("gives each local space host folders of its own, apart from Computer's and from each other", () => {
    const lab = join("/srv/turnpanel", "spaces", "spc_lab");
    expect(layout.dir("spc_lab")).toBe(lab);
    expect(layout.folder("spc_lab")).toBe(join(lab, "folder"));
    expect(layout.workdir("spc_lab", "/work/notes")).toBe(join(lab, "work", "notes"));
    expect(layout.workdir("spc_lab", "/space/apps")).toBe(join(lab, "folder", "apps"));
    // A path that is already the host's own stays as given.
    expect(layout.workdir("spc_lab", "/Users/ana/Projects")).toBe("/Users/ana/Projects");
    expect(layout.home("spc_lab", "m-ana")).toBe(join(lab, "home", "m-ana"));
    expect(layout.workdir("spc_bench", "/work")).toBe(join("/srv/turnpanel", "spaces", "spc_bench", "work"));
  });
});
