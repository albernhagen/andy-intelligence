import { describe, expect, it } from "vitest";
import type { SystemReviewRun, SystemReviewSummary } from "../entities/system-review";
import type { SystemReviewStore, SystemReviewSummaryStore } from "../ports/system-review-store";

export const systemReviewRun = (over: Partial<SystemReviewRun> = {}): SystemReviewRun => ({
  id: "security-o-r-7",
  projectId: "p1",
  type: "security",
  ranAt: "2026-12-06T12:00:00.000Z",
  verdict: "concerns",
  summary: "1 open risk.",
  source: {
    kind: "security_review_pr",
    repo: "o/r",
    number: 7,
    url: "https://github.com/o/r/pull/7",
    mergeSha: "a".repeat(40),
  },
  coverage: [{ scope: "areas", label: "Areas", required: 2, read: 2, floor: 1 }],
  severityCounts: { critical: 0, high: 0, medium: 1, low: 0 },
  findings: [
    {
      id: "R1",
      severity: "medium",
      title: "A risk",
      evidence: "",
      status: "open",
      ticketKey: null,
      reason: null,
    },
  ],
  findingsTotal: 1,
  sourceVersion: "2026-12-06T12:00:00.000Z",
  recordedAt: "2026-12-06T12:00:01.000Z",
  ...over,
});

/** `make` must return a store with nothing in it for projects `p1` and `p2`. */
export function systemReviewStoreContract(
  name: string,
  make: () => Promise<SystemReviewStore>,
): void {
  describe(`SystemReviewStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNone", async () => {
      const store = await make();
      expect(await store.get("p1", "security-o-r-7")).toBeNull();
      expect(await store.list("p1", 10)).toEqual([]);
    });

    it("GivenARun_WhenPut_ThenReadBackInItsProjectOnly", async () => {
      const store = await make();
      expect(await store.put(systemReviewRun())).toEqual(systemReviewRun());
      expect(await store.get("p1", "security-o-r-7")).toEqual(systemReviewRun());
      expect(await store.get("p2", "security-o-r-7")).toBeNull();
      expect(await store.list("p2", 10)).toEqual([]);
    });

    it("GivenAStoredRun_WhenPutFromANewerOrSameVersion_ThenReplaced", async () => {
      const store = await make();
      await store.put(systemReviewRun());
      const newer = systemReviewRun({
        verdict: "pass",
        sourceVersion: "2026-12-06T13:00:00.000Z",
      });
      expect(await store.put(newer)).toEqual(newer);
      expect((await store.get("p1", newer.id))?.verdict).toBe("pass");
    });

    it("GivenAStoredRun_WhenPutFromAnOlderVersion_ThenNothingWrittenAndStoredReturned", async () => {
      const store = await make();
      const newer = systemReviewRun({ sourceVersion: "2026-12-06T13:00:00.000Z" });
      await store.put(newer);
      const stale = systemReviewRun({ verdict: "fail" });
      expect(await store.put(stale)).toEqual(newer);
      expect((await store.get("p1", newer.id))?.verdict).toBe("concerns");
    });

    it("GivenSeveralRuns_WhenListed_ThenNewestFirstAndCapped", async () => {
      const store = await make();
      for (const [id, ranAt] of [
        ["a", "2026-12-01T00:00:00.000Z"],
        ["b", "2026-12-03T00:00:00.000Z"],
        ["c", "2026-12-02T00:00:00.000Z"],
      ] as const) {
        await store.put(systemReviewRun({ id, ranAt }));
      }
      expect((await store.list("p1", 10)).map((r) => r.id)).toEqual(["b", "c", "a"]);
      expect((await store.list("p1", 2)).map((r) => r.id)).toEqual(["b", "c"]);
    });

    it("GivenAStoredRun_WhenUpdated_ThenTheChangeIsStoredAndReturned", async () => {
      const store = await make();
      await store.put(systemReviewRun());
      const out = await store.update("p1", "security-o-r-7", (r) =>
        r ? { ...r, verdict: "pass" } : null,
      );
      expect(out?.verdict).toBe("pass");
      expect((await store.get("p1", "security-o-r-7"))?.verdict).toBe("pass");
    });

    it("GivenNothingStored_WhenAnUpdateReturnsARun_ThenItIsStored", async () => {
      const store = await make();
      const run = systemReviewRun({ verdict: "skipped", reviewedCommit: "a".repeat(40) });
      expect(await store.update("p1", run.id, (r) => r ?? run)).toEqual(run);
      expect(await store.get("p1", run.id)).toEqual(run);
    });

    it("GivenAnUpdateReturningNull_WhenApplied_ThenNothingWritten", async () => {
      const store = await make();
      expect(await store.update("p1", "none", () => null)).toBeNull();
      await store.put(systemReviewRun());
      expect(await store.update("p1", "security-o-r-7", () => null)).toEqual(systemReviewRun());
    });

    it("GivenAnUpdateChangingTheId_WhenApplied_ThenRejected", async () => {
      const store = await make();
      await store.put(systemReviewRun());
      await expect(
        store.update("p1", "security-o-r-7", (r) => (r ? { ...r, id: "other" } : null)),
      ).rejects.toThrow();
    });

    it("GivenAnInvalidRun_WhenPut_ThenRejected", async () => {
      const store = await make();
      await expect(store.put(systemReviewRun({ id: "has/slash" }))).rejects.toThrow();
    });
  });
}

export const systemReviewSummary = (
  over: Partial<SystemReviewSummary> = {},
): SystemReviewSummary => ({
  projectId: "p1",
  week: "2026-11-30",
  status: "done",
  attempts: 1,
  startedAt: "2026-12-03T06:00:00.000Z",
  writtenAt: "2026-12-03T06:00:20.000Z",
  health: "watch",
  headline: "Steady; one design concern to plan for.",
  overview: "Architecture passes; design has one **medium** finding.",
  changed: ["Design: 1 new medium finding."],
  risks: [],
  nextTickets: [{ title: "Fix the inbox contrast", why: "Closes the design finding." }],
  product: [],
  architecture: [],
  notes: null,
  cost: null,
  reviewRunIds: ["weekly-design-2026-11-30"],
  runId: "run-1",
  failure: null,
  ...over,
});

/** `make` must return a store with nothing in it for projects `p1` and `p2`. */
export function systemReviewSummaryStoreContract(
  name: string,
  make: () => Promise<SystemReviewSummaryStore>,
): void {
  describe(`SystemReviewSummaryStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNone", async () => {
      const store = await make();
      expect(await store.get("p1", "2026-11-30")).toBeNull();
      expect(await store.list("p1", 10)).toEqual([]);
    });

    it("GivenNothingStored_WhenUpdated_ThenWrittenInItsProjectOnly", async () => {
      const store = await make();
      const out = await store.update("p1", "2026-11-30", (s) => s ?? systemReviewSummary());
      expect(out).toEqual(systemReviewSummary());
      expect(await store.get("p1", "2026-11-30")).toEqual(systemReviewSummary());
      expect(await store.get("p2", "2026-11-30")).toBeNull();
    });

    it("GivenAnUpdateReturningNull_WhenApplied_ThenNothingWritten", async () => {
      const store = await make();
      expect(await store.update("p1", "2026-11-30", () => null)).toBeNull();
      await store.update("p1", "2026-11-30", () => systemReviewSummary());
      expect(await store.update("p1", "2026-11-30", () => null)).toEqual(systemReviewSummary());
    });

    it("GivenAnUpdateChangingTheWeek_WhenApplied_ThenRejected", async () => {
      const store = await make();
      await expect(
        store.update("p1", "2026-11-30", () => systemReviewSummary({ week: "2026-12-07" })),
      ).rejects.toThrow();
    });

    it("GivenSeveralWeeks_WhenListed_ThenNewestFirstAndCapped", async () => {
      const store = await make();
      for (const week of ["2026-11-16", "2026-11-30", "2026-11-23"]) {
        await store.update("p1", week, () => systemReviewSummary({ week }));
      }
      expect((await store.list("p1", 10)).map((s) => s.week)).toEqual([
        "2026-11-30",
        "2026-11-23",
        "2026-11-16",
      ]);
      expect((await store.list("p1", 1)).map((s) => s.week)).toEqual(["2026-11-30"]);
      expect(await store.list("p2", 10)).toEqual([]);
    });
  });
}
