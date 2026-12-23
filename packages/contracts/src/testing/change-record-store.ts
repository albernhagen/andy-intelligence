import { describe, expect, it } from "vitest";
import type { ChangeRecord } from "../entities/change-records";
import type { ChangeRecordStore } from "../ports/change-records";

const window = {
  from: "2026-12-01T00:00:00.000Z",
  to: "2026-12-15T00:00:00.000Z",
  count: 3,
  total: 10,
  complete: true,
};

export function changeRecordFixture(id: string, over: Partial<ChangeRecord> = {}): ChangeRecord {
  return {
    id,
    projectId: "ai",
    sourceProjectId: "ai",
    source: "config_proposal",
    configChangeId: id,
    ticketId: null,
    ticketKey: null,
    pullRequest: { repo: "o/r", number: 1 },
    signal: { kind: "finding_kind", findingKind: "missing-test" },
    mergedAt: "2026-12-15T00:00:00.000Z",
    before: window,
    after: null,
    dueAt: "2026-12-29T00:00:00.000Z",
    extended: false,
    verdict: null,
    decidedAt: null,
    ...over,
  };
}

/** What every ChangeRecordStore must do (AI-941): the fake and the Firestore adapter run it. */
export function changeRecordStoreContract(name: string, make: () => Promise<ChangeRecordStore>) {
  describe(`ChangeRecordStore contract: ${name}`, () => {
    it("GivenAStoredRecord_WhenCreatedAgain_ThenNothingIsWritten", async () => {
      const store = await make();
      expect(await store.create(changeRecordFixture("a"))).toBe(true);
      expect(await store.create(changeRecordFixture("a", { extended: true }))).toBe(false);
      expect((await store.get("ai", "a"))?.extended).toBe(false);
      expect(await store.get("other", "a")).toBeNull();
    });

    it("GivenRecords_WhenListingDue_ThenOnlyUndecidedPastDueComeEarliestFirst", async () => {
      const store = await make();
      await store.create(changeRecordFixture("late", { dueAt: "2026-12-30T00:00:00.000Z" }));
      await store.create(changeRecordFixture("b", { dueAt: "2026-12-29T00:00:00.000Z" }));
      await store.create(changeRecordFixture("a", { dueAt: "2026-12-28T00:00:00.000Z" }));
      await store.create(changeRecordFixture("done", { dueAt: null, verdict: "helped" }));
      const due = await store.listDue("ai", "2026-12-29T00:00:00.000Z", 5);
      expect(due.map((r) => r.id)).toEqual(["a", "b"]);
      expect(await store.listDue("ai", "2026-12-29T00:00:00.000Z", 1)).toHaveLength(1);
    });

    it("GivenRecords_WhenListingASource_ThenNewestMergeFirstAndCapped", async () => {
      const store = await make();
      await store.create(changeRecordFixture("old", { mergedAt: "2026-12-01T00:00:00.000Z" }));
      await store.create(changeRecordFixture("new"));
      await store.create(changeRecordFixture("theirs", { sourceProjectId: "other" }));
      await store.put({
        ...changeRecordFixture("old", { mergedAt: "2026-12-01T00:00:00.000Z" }),
        extended: true,
      });
      const listed = await store.listForSource("ai", 50);
      expect(listed.map((r) => r.id)).toEqual(["new", "old"]);
      expect(listed[1]?.extended).toBe(true);
    });
  });
}
