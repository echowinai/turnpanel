import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { makeJob as fixture } from "../testing/fixtures";
import {
  addJobEntry,
  CROSS_SPACE_REFRESH_MS,
  invalidateJobSearch,
  patchJobDeleted,
  patchJobEntry,
  toolKey,
} from "./hooks";
import { type JobsCache, jobFitsList, jobsInCache } from "./job-cache";

const makeJob = (over: Partial<Parameters<typeof fixture>[0]> & { id: string }) =>
  fixture({ title: over.id, ...over });

// The sidebar's lists are paged (`useToolPages`), so a new job, a stream patch and a delete reach every page.

const paged = (input: object, ...pages: ReturnType<typeof makeJob>[][]) => ({
  key: [...toolKey("jobs.list", "spc_1", { ...input, limit: 50 }), "pages"],
  data: { pages: pages.map((items) => ({ items, next: null })), pageParams: pages.map(() => undefined) },
});

describe("cached job lists", () => {
  it("puts a new job at the top of each list it belongs in, and only those", () => {
    const client = new QueryClient();
    const regular = paged(
      { excludeAppIds: ["app_stories"] },
      [makeJob({ id: "job_b" })],
      [makeJob({ id: "job_a" })],
    );
    const apps = paged({ appIds: ["app_stories"] }, [
      makeJob({ id: "job_s", origin: { kind: "app", appId: "app_stories" } }),
    ]);
    const archived = paged({ archivedOnly: true }, []);
    for (const q of [regular, apps, archived]) client.setQueryData(q.key, q.data);

    addJobEntry(client, "spc_1", makeJob({ id: "job_c", title: "New" }));
    const ids = (key: readonly unknown[]) =>
      jobsInCache(client.getQueryData<JobsCache>(key)).map((j) => j.id);
    expect(ids(regular.key)).toEqual(["job_c", "job_b", "job_a"]);
    expect(ids(apps.key)).toEqual(["job_s"]);
    expect(ids(archived.key)).toEqual([]);

    addJobEntry(client, "spc_1", makeJob({ id: "job_t", origin: { kind: "app", appId: "app_stories" } }));
    expect(ids(apps.key)).toEqual(["job_t", "job_s"]);
    expect(ids(regular.key)).toEqual(["job_c", "job_b", "job_a"]);
  });

  it("patches and removes a job on whichever page it is", () => {
    const client = new QueryClient();
    const regular = paged({}, [makeJob({ id: "job_b" })], [makeJob({ id: "job_a", title: "Old" })]);
    client.setQueryData(regular.key, regular.data);
    patchJobEntry(client, "spc_1", {
      id: "job_a",
      title: "Renamed",
      status: "running",
      harness: "pi",
      archivedAt: null,
    });
    expect(
      jobsInCache(client.getQueryData<JobsCache>(regular.key)).find((j) => j.id === "job_a")?.title,
    ).toBe("Renamed");
    patchJobDeleted(client, "spc_1", "job_a");
    expect(jobsInCache(client.getQueryData<JobsCache>(regular.key)).map((j) => j.id)).toEqual(["job_b"]);
  });

  it("counts a job under an app's job as that app's", () => {
    const helper = makeJob({ id: "job_h", parentJobId: "job_s", ancestorAppId: "app_stories" });
    expect(jobFitsList({ excludeAppIds: ["app_stories"] }, helper)).toBe(false);
    expect(jobFitsList({ appIds: ["app_stories"] }, helper)).toBe(true);
    expect(jobFitsList({ ownerId: "usr_other" }, helper)).toBe(false);
  });

  it("never adds a new job to a list of named jobs, such as the pins", () => {
    const job = makeJob({ id: "job_new" });
    expect(jobFitsList({ ids: ["job_pinned"] }, job)).toBe(false);
    expect(jobFitsList({ ids: ["job_new"] }, job)).toBe(true);
  });
});

describe("cross-space job refresh", () => {
  it("refreshes at once, then shares one refresh per window however many jobs change", async () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const recent = () => invalidate.mock.calls.filter(([f]) => f?.queryKey?.[1] === "jobs.recent").length;
      for (let i = 0; i < 100; i++) invalidateJobSearch(client);
      expect(recent()).toBe(1);
      await vi.advanceTimersByTimeAsync(CROSS_SPACE_REFRESH_MS);
      expect(recent()).toBe(2);
      await vi.advanceTimersByTimeAsync(CROSS_SPACE_REFRESH_MS * 3);
      expect(recent()).toBe(2);
      invalidateJobSearch(client);
      expect(recent()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
