import { expect, it } from "vitest";
import { checkArchiveWarnings } from "./container-import.js";

it("skips stale Unix sockets in a stopped disk but refuses other archive warnings", () => {
  const sockets =
    "tar: ./home/m-sam/worker.sock: socket ignored\ntar: ./work/temporary socket: socket ignored\n";
  expect(() => checkArchiveWarnings(sockets)).not.toThrow();
  expect(() => checkArchiveWarnings(sockets + "tar: ./work/notes: file changed as we read it\n")).toThrow(
    "file changed",
  );
  expect(() => checkArchiveWarnings("tar: ./work/notes: Cannot open: Permission denied")).toThrow(
    "Permission denied",
  );
});
