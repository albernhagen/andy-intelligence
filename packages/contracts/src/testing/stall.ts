import { describe, expect, it } from "vitest";
import { ladderOf, type FoundStall } from "../entities/stall";
import type { StallStore } from "../ports/stall";

const found = (ticketId: string, over: Partial<FoundStall> = {}): FoundStall => ({
  ticketId,
  ticketKey: ticketId.toUpperCase(),
  stage: "in_progress",
  prNumber: null,
  idleSince: "2026-12-22T08:00:00.000Z",
  blocked: [],
  ...over,
});

const T1 = "2026-12-22T11:00:00.000Z";
const T2 = "2026-12-22T12:00:00.000Z";

/** AI-987. `make` must return a store with nothing in it for projects `p` and `q`. */
export function stallStoreContract(name: string, make: () => Promise<StallStore>) {
  describe(`StallStore contract: ${name}`, () => {
    it("opens found stalls and keeps a known one's first-seen time", async () => {
      const store = await make();
      await store.record("p", [found("a")], [], T1);
      await store.record("p", [found("a", { blocked: ["P-2"] }), found("b")], [], T2);
      const open = await store.listOpen("p");
      expect(open.map((s) => [s.ticketId, s.firstSeenAt, s.lastSeenAt])).toEqual([
        ["a", T1, T2],
        ["b", T2, T2],
      ]);
      expect(open[0]!.blocked).toEqual(["P-2"]);
    });

    it("closes a stall the next check no longer finds", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b")], [], T1);
      await store.record("p", [found("b")], [], T2);
      expect((await store.listOpen("p")).map((s) => s.ticketId)).toEqual(["b"]);
    });

    it("keeps an unjudged ticket's stall open as it was", async () => {
      const store = await make();
      await store.record("p", [found("a")], [], T1);
      await store.record("p", [], ["a"], T2);
      const [a] = await store.listOpen("p");
      expect(a?.lastSeenAt).toBe(T1);
    });

    it("records an action, keeps it across a close and reopen, and lists it by time", async () => {
      const store = await make();
      const action = {
        kind: "started" as const,
        step: "build" as const,
        fixKey: null,
        note: "Started a build",
        at: T1,
      };
      await store.record("p", [found("a"), found("b")], [], T1);
      await store.setAction("p", "a", action);
      await store.setAction("p", "zz", action);
      await store.record("p", [found("b")], [], T2);
      await store.record("p", [found("a"), found("b")], [], T2);
      const [a, b] = await store.listOpen("p");
      expect(a?.action).toEqual(action);
      expect(b?.action).toBeNull();
      expect((await store.listActedSince("p", T1)).map((s) => s.ticketId)).toEqual(["a"]);
      expect(await store.listActedSince("p", T2)).toEqual([]);
      expect(await store.listActedSince("q", T1)).toEqual([]);
    });

    it("writes the ladder by compare-and-set, once per step, and resets it on a new stall", async () => {
      const store = await make();
      await store.record("p", [found("a")], [], T1);
      const rung = { step: "fix" as const, outcome: "started" as const, note: "Started", at: T1 };
      const one = { stallSince: T1, rungs: [rung] };
      expect(await store.writeLadder("p", "a", null, one)).toBe(true);
      // A second instance with the same expected state loses.
      expect(await store.writeLadder("p", "a", null, one)).toBe(false);
      // A hold is part of the state: only one instance records it or takes the step after it.
      const held = { ...one, heldAt: T1 };
      expect(await store.writeLadder("p", "a", one, held)).toBe(true);
      expect((await store.listOpen("p"))[0]?.ladder).toEqual(held);
      expect(await store.writeLadder("p", "a", one, held)).toBe(false);
      expect(await store.writeLadder("p", "a", held, one)).toBe(true);
      // No record, or the wrong stall: nothing written.
      expect(await store.writeLadder("p", "zz", null, one)).toBe(false);
      expect(await store.writeLadder("p", "a", one, { stallSince: T2, rungs: [] })).toBe(false);
      await store.record("p", [found("a")], [], T2);
      expect((await store.listOpen("p"))[0]?.ladder).toEqual(one);
      // Work restarts: the stall closes, and when it opens again its ladder starts empty.
      await store.record("p", [], [], T2);
      expect(await store.writeLadder("p", "a", one, { stallSince: T1, rungs: [] })).toBe(false);
      await store.record("p", [found("a")], [], T2);
      const [a] = await store.listOpen("p");
      expect(a && ladderOf(a)).toBeNull();
      // The earlier stall's steps stay stored, so the hourly cap still counts them.
      expect(a?.ladder).toEqual(one);
      expect(await store.writeLadder("p", "a", null, { stallSince: T2, rungs: [rung] })).toBe(true);
    });

    it("lists the records closed since a time, with their ladders", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b")], [], T1);
      const one = {
        stallSince: T1,
        rungs: [{ step: "fix" as const, outcome: "started" as const, note: "Started", at: T1 }],
      };
      expect(await store.writeLadder("p", "a", null, one)).toBe(true);
      await store.record("p", [found("b")], [], T2);
      const closed = await store.listClosedSince("p", T2);
      expect(closed.map((s) => [s.ticketId, s.closedAt])).toEqual([["a", T2]]);
      expect(closed[0]?.ladder).toEqual(one);
      expect(await store.listClosedSince("p", "2026-12-22T13:00:00.000Z")).toEqual([]);
      expect(await store.listClosedSince("q", T1)).toEqual([]);
    });

    it("keeps projects apart and caps the read", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b")], [], T1);
      await store.record("q", [], [], T2);
      expect(await store.listOpen("q")).toEqual([]);
      expect(await store.listOpen("p", 1)).toHaveLength(1);
    });
  });
}
