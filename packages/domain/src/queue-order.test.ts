import { MERGE_QUEUE_MAX_BLOCKERS, MergeQueueEntry } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { orderQueue, queueTicketFacts, waitsOnBlocker } from "./queue-order";

const entry = (
  number: number,
  ticket: { key: string; rank: string; blockedBy?: string[]; urgent?: boolean } | null = null,
): MergeQueueEntry => ({
  projectId: "ai",
  number,
  kind: "gate",
  enqueuedAt: "2026-12-13T10:00:00.000Z",
  enqueuedBy: "system",
  headSha: "a".repeat(40),
  syncs: 0,
  syncRequestedSha: null,
  judgedSince: null,
  approval: null,
  approvedDiff: null,
  lastNote: null,
  ...(ticket ? queueTicketFacts({ blockedBy: [], ...ticket }) : {}),
});
const numbers = (entries: readonly MergeQueueEntry[]) => entries.map((e) => e.number);

describe("orderQueue", () => {
  it("GivenPrBDependsOnPrAAndBQueuedFirst_WhenOrdered_ThenAComesBeforeB", () => {
    const b = entry(2, { key: "AI-2", rank: "a", blockedBy: ["AI-1"] });
    const a = entry(1, { key: "AI-1", rank: "z" });
    expect(numbers(orderQueue([b, a]))).toEqual([1, 2]);
  });

  it("GivenNoDependencies_WhenOrdered_ThenBoardOrderLowerRankFirst", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "m" }),
      entry(2, { key: "AI-2", rank: "c" }),
      entry(3, { key: "AI-3", rank: "x" }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([2, 1, 3]);
  });

  it("GivenEqualRanksOrNoTicket_WhenOrdered_ThenRankedFirstAndTheStoredOrderKept", () => {
    const entries = [
      entry(5),
      entry(1, { key: "AI-1", rank: "m" }),
      entry(4),
      entry(2, { key: "AI-2", rank: "m" }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([1, 2, 5, 4]);
  });

  it("GivenABlockerThatIsNotQueued_WhenOrdered_ThenBoardOrderOnly", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "m" }),
      entry(2, { key: "AI-2", rank: "c", blockedBy: ["AI-9"] }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([2, 1]);
  });

  it("GivenAChainOfBlockers_WhenOrdered_ThenEachAfterItsBlockerAndOthersByBoard", () => {
    const entries = [
      entry(3, { key: "AI-3", rank: "a", blockedBy: ["AI-2"] }),
      entry(2, { key: "AI-2", rank: "b", blockedBy: ["AI-1"] }),
      entry(4, { key: "AI-4", rank: "c" }),
      entry(1, { key: "AI-1", rank: "d" }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([4, 1, 2, 3]);
  });

  it("GivenACycle_WhenOrdered_ThenBoardOrderBreaksItAndEveryEntryStays", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "b", blockedBy: ["AI-2"] }),
      entry(2, { key: "AI-2", rank: "a", blockedBy: ["AI-1"] }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([2, 1]);
  });

  it("GivenAnUrgentTicketsPr_WhenOrdered_ThenItComesBeforeHigherRankedPrsThatAreNotUrgent", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "a" }),
      entry(2, { key: "AI-2", rank: "z", urgent: true }),
      entry(3),
    ];
    expect(numbers(orderQueue(entries))).toEqual([2, 1, 3]);
  });

  it("GivenAnUrgentPrWithAQueuedBlocker_WhenOrdered_ThenItsBlockerStillMergesFirst", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "a" }),
      entry(2, { key: "AI-2", rank: "b", urgent: true, blockedBy: ["AI-3"] }),
      entry(3, { key: "AI-3", rank: "z" }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([3, 2, 1]);
  });

  it("GivenTwoUrgentPrs_WhenOrdered_ThenBoardRankThenStoredOrderAmongThem", () => {
    const entries = [
      entry(1, { key: "AI-1", rank: "m", urgent: true }),
      entry(2, { key: "AI-2", rank: "a" }),
      entry(3, { key: "AI-3", rank: "c", urgent: true }),
      entry(4, { key: "AI-4", rank: "c", urgent: true }),
    ];
    expect(numbers(orderQueue(entries))).toEqual([3, 4, 1, 2]);
  });

  it("GivenAStoredEntryWithNoUrgentValue_WhenOrdered_ThenItIsNotUrgent", () => {
    const old = MergeQueueEntry.parse({ ...entry(1), ticketKey: "AI-1", blockedBy: [], rank: "a" });
    expect(old.urgent).toBeUndefined();
    const urgent = entry(2, { key: "AI-2", rank: "z", urgent: true });
    expect(numbers(orderQueue([old, urgent]))).toEqual([2, 1]);
  });

  it("GivenAnOrderedQueue_WhenParsedAsStored_ThenTheEntriesStayValid", () => {
    const ordered = orderQueue([entry(2, { key: "AI-2", rank: "a", blockedBy: ["AI-1"] })]);
    expect(MergeQueueEntry.parse(ordered[0])).toMatchObject({ ticketKey: "AI-2", rank: "a" });
  });
});

describe("waitsOnBlocker", () => {
  const a = entry(1, { key: "AI-1", rank: "a" });
  const b = entry(2, { key: "AI-2", rank: "b", blockedBy: ["AI-1"] });
  const c = entry(3, { key: "AI-3", rank: "c" });

  it("GivenItsBlockerQueuedAhead_WhenChecked_ThenItWaits", () => {
    expect(waitsOnBlocker([a, b, c], 1)).toBe(true);
    expect(waitsOnBlocker([a, b, c], 0)).toBe(false);
    expect(waitsOnBlocker([a, b, c], 2)).toBe(false);
  });

  it("GivenTheFrontPrRemovedAfterItsChecksFailed_WhenChecked_ThenTheNextPrProceeds", () => {
    const queue = orderQueue([b, a, c]);
    expect(waitsOnBlocker(queue, queue.indexOf(b))).toBe(true);
    const afterDrop = queue.filter((e) => e.number !== a.number);
    expect(waitsOnBlocker(afterDrop, afterDrop.indexOf(b))).toBe(false);
    expect(numbers(afterDrop)).toEqual([2, 3]);
  });

  it("GivenAnEntryStoredBeforeTheFactsOrOutOfRange_WhenChecked_ThenItDoesNotWait", () => {
    expect(waitsOnBlocker([entry(1), entry(2)], 1)).toBe(false);
    expect(waitsOnBlocker([a], 5)).toBe(false);
  });
});

describe("queueTicketFacts", () => {
  it("GivenNoTicket_WhenRead_ThenNoFacts", () => {
    expect(queueTicketFacts(null)).toEqual({
      ticketKey: null,
      blockedBy: [],
      rank: null,
      urgent: false,
    });
  });

  it("GivenATicketWithOrWithoutTheUrgentMark_WhenRead_ThenUrgentCopiedAndAbsentIsFalse", () => {
    expect(queueTicketFacts({ key: "AI-1", rank: "a", blockedBy: [], urgent: true }).urgent).toBe(
      true,
    );
    expect(queueTicketFacts({ key: "AI-1", rank: "a", blockedBy: [] }).urgent).toBe(false);
  });

  it("GivenRepeatsSelfAndTooManyBlockersOrALongRank_WhenRead_ThenCutToTheCaps", () => {
    const many = Array.from({ length: MERGE_QUEUE_MAX_BLOCKERS + 10 }, (_, i) => `AI-${i + 100}`);
    const facts = queueTicketFacts({
      key: "AI-1",
      rank: "r".repeat(201),
      blockedBy: ["AI-1", "AI-2", "AI-2", "", ...many],
    });
    expect(facts.blockedBy![0]).toBe("AI-2");
    expect(facts.blockedBy).toHaveLength(MERGE_QUEUE_MAX_BLOCKERS);
    expect(facts.rank).toBeNull();
    expect(facts.ticketKey).toBe("AI-1");
  });
});
