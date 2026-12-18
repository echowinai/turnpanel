import { lstatSync } from "node:fs";
import { listSegments, sealFile, segmentFile } from "./segments.js";

export interface Segment {
  name: string;
  size: number;
  data: string;
  seal: string;
}

export function stamp(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return { size: 0, id: "" };
  if (!s.isFile()) throw new Error("Expected a regular audit file");
  return { size: Number(s.size), id: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/") };
}

export function manifest(dir: string): Segment[] {
  return listSegments(dir).map((name) => {
    const data = stamp(segmentFile(dir, name));
    return { name, size: data.size, data: data.id, seal: stamp(sealFile(dir, name)).id };
  });
}

// Only changes made by this writer may advance an in-flight boundary or checkpoint.
// Keep the original snapshot immutable for the worker.
export class FileGuard {
  private expected = new Map<string, Segment>();
  private changed = false;
  constructor(files: Segment[]) {
    for (const file of files) this.expected.set(file.name, { ...file });
  }
  before(name: string, id: string) {
    if ((this.expected.get(name)?.data ?? "") !== id) this.changed = true;
  }
  appended(name: string, path: string, size: number) {
    const data = stamp(path);
    if (data.size !== size || this.expected.get(name)?.seal) this.changed = true;
    this.expected.set(name, { name, size, data: data.id, seal: "" });
  }
  sealed(name: string, path: string) {
    const file = this.expected.get(name);
    if (!file || file.seal) this.changed = true;
    else file.seal = stamp(path).id;
  }
  matches(files: Segment[]) {
    return (
      !this.changed &&
      files.length === this.expected.size &&
      files.every((f) => {
        const e = this.expected.get(f.name);
        return e?.data === f.data && e.seal === f.seal;
      })
    );
  }
}
