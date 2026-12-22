import { describe, expect, it } from "vitest";
import type { FoundStall, StallAction } from "../entities/stall";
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
const T3 = "2026-12-22T13:00:00.000Z";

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

    it("keeps projects apart and caps the read", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b")], [], T1);
      await store.record("q", [], [], T2);
      expect(await store.listOpen("q")).toEqual([]);
      expect(await store.listOpen("p", 1)).toHaveLength(1);
    });

    // AI-988: what was done about a stall, and the daily start count.
    const started = (at: string): StallAction => ({
      kind: "started",
      step: "build",
      at,
      fixKey: null,
      refusal: null,
      note: "Started its build.",
    });

    it("records an action, keeps it through the next check, and when the stall comes back", async () => {
      const store = await make();
      await store.record("p", [found("a")], [], T1);
      await store.setAction("p", "a", started(T1));
      await store.record("p", [found("a")], [], T2);
      expect((await store.listOpen("p"))[0]?.action).toEqual(started(T1));
      await store.record("p", [], [], T2);
      await store.record("p", [found("a")], [], T3);
      const [back] = await store.listOpen("p");
      expect(back?.firstSeenAt).toBe(T3);
      expect(back?.action).toEqual(started(T1));
    });

    it("ignores an action for a ticket with no stall", async () => {
      const store = await make();
      await store.setAction("p", "none", started(T1));
      expect(await store.listOpen("p")).toEqual([]);
      expect(await store.startedSince("p", T1)).toBe(0);
    });

    it("counts starts since a time, closed stalls included, flagged ones not", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b"), found("c")], [], T1);
      await store.setAction("p", "a", started(T1));
      await store.setAction("p", "b", started(T2));
      await store.setAction("p", "c", { ...started(T2), kind: "flagged", fixKey: "AI-9" });
      await store.record("p", [], [], T2);
      expect(await store.startedSince("p", T1)).toBe(2);
      expect(await store.startedSince("p", T2)).toBe(1);
      expect(await store.startedSince("q", T1)).toBe(0);
    });

    it("counts every start, even after a later flagged action replaces it", async () => {
      const store = await make();
      await store.record("p", [found("a")], [], T1);
      await store.setAction("p", "a", started(T1));
      await store.setAction("p", "a", started(T2));
      await store.setAction("p", "a", { ...started(T3), kind: "flagged", fixKey: "AI-9" });
      await store.record("p", [found("a")], [], T3);
      expect(await store.startedSince("p", T1)).toBe(2);
      expect(await store.startedSince("p", T2)).toBe(1);
      expect(await store.startedSince("p", T3)).toBe(0);
      expect((await store.listOpen("p"))[0]?.action?.kind).toBe("flagged");
    });
  });
}
