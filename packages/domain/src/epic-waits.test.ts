import { emptyMergeQueue, type MergeQueueEntry, type Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { epicTicketWait, queuePositions } from "./epic-waits";

const t = (over: Partial<Ticket> = {}) =>
  ({ id: "t1", stage: "ready", touches: ["src/a.ts"], ...over }) as Ticket;
const facts = { leases: [], building: [], limit: 2 };

describe("epicTicketWait", () => {
  it("GivenAnOpenBlocker_WhenReady_ThenBlockerNamesIt", () => {
    expect(epicTicketWait(t(), { openBlockers: ["AI-1"] }, facts)).toEqual({
      reason: "blocker",
      by: "AI-1",
    });
  });
  it("GivenTheEpicAtItsLimit_WhenReady_ThenCap", () => {
    const w = epicTicketWait(t(), { openBlockers: [] }, { ...facts, building: ["AI-2", "AI-3"] });
    expect(w).toEqual({ reason: "cap", by: "AI-2" });
  });
  it("GivenAnOverlappingLease_WhenReady_ThenLeaseNamesTheHolder", () => {
    const lease = { ticketId: "t9", ticketKey: "AI-9", paths: ["src/a.ts"], takenAt: "x" };
    expect(epicTicketWait(t(), { openBlockers: [] }, { ...facts, leases: [lease] })).toEqual({
      reason: "lease",
      by: "AI-9",
    });
  });
  it("GivenNotReady_ThenNoWait", () => {
    expect(epicTicketWait(t({ stage: "backlog" }), { openBlockers: ["AI-1"] }, facts)).toBeNull();
  });
});

describe("queuePositions", () => {
  it("GivenQueuedEntries_ThenPositionsFollowMergeOrder", () => {
    const e = (projectId: string, ticketKey: string) =>
      ({ projectId, ticketKey, number: 1 }) as MergeQueueEntry;
    const q = {
      ...emptyMergeQueue("a/b"),
      entries: [e("ai", "AI-5"), e("ops", "OPS-1"), e("ai", "AI-6")],
    };
    const p = queuePositions("ai", [q]);
    expect(p.get("AI-6")).toEqual({ position: 2, of: 2 });
    expect(p.get("AI-5")).toEqual({ position: 1, of: 2 });
    expect(p.has("OPS-1")).toBe(false);
  });
});
