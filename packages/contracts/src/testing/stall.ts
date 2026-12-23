import { describe, expect, it } from "vitest";
import type { FoundStall } from "../entities/stall";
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

    it("keeps projects apart and caps the read", async () => {
      const store = await make();
      await store.record("p", [found("a"), found("b")], [], T1);
      await store.record("q", [], [], T2);
      expect(await store.listOpen("q")).toEqual([]);
      expect(await store.listOpen("p", 1)).toHaveLength(1);
    });
  });
}
