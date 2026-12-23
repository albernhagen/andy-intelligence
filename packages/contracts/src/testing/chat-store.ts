import { describe, expect, it } from "vitest";
import type { ChatProposal, ItemStoredChat } from "../entities/chat";
import type { ItemChatStore } from "../ports/chat-store";

const proposal: ChatProposal = {
  id: "p1",
  tool: "move_ticket",
  args: { ticket: "AI-7", to: "ready" },
  why: "The questions are answered.",
  summary: "Move AI-7 to ready",
  runId: "run-1",
  anchorVersion: "2026-12-23T09:00:00.000Z",
  proposedAt: "2026-12-23T10:00:00.000Z",
  status: "proposed",
  result: null,
  settledAt: null,
};

const chat = (rev: string, proposals: ChatProposal[] = []): ItemStoredChat => ({
  messages: [
    {
      role: "user",
      text: "Why did it fail?",
      at: "2026-12-23T10:00:00.000Z",
      runId: null,
      fetched: [],
    },
  ],
  spentMicroUsd: 10,
  startedAt: "2026-12-23T10:00:00.000Z",
  updatedAt: "2026-12-23T10:00:00.000Z",
  rev,
  proposals,
});

/** `make` must return a store with nothing stored for projects `p1` and `p2`. */
export function itemChatStoreContract(name: string, make: () => Promise<ItemChatStore>): void {
  describe(`ItemChatStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("p1", "project")).toBeNull();
    });

    it("GivenAConversationPerAnchor_WhenRead_ThenEachAnchorAndProjectKeepsItsOwn", async () => {
      const store = await make();
      expect(await store.put("p1", "ticket:AI-7", chat("a"), null)).toBe(true);
      expect(await store.put("p1", "project", chat("b"), null)).toBe(true);
      expect((await store.get("p1", "ticket:AI-7"))?.rev).toBe("a");
      expect((await store.get("p1", "project"))?.rev).toBe("b");
      expect(await store.get("p2", "ticket:AI-7")).toBeNull();
    });

    it("GivenAStaleRev_WhenPut_ThenNothingIsWritten", async () => {
      const store = await make();
      await store.put("p1", "run:r1", chat("a"), null);
      expect(await store.put("p1", "run:r1", chat("c"), "old")).toBe(false);
      expect(await store.put("p1", "run:r1", chat("c"), null)).toBe(false);
      expect((await store.get("p1", "run:r1"))?.rev).toBe("a");
      expect(await store.put("p1", "run:r1", chat("c"), "a")).toBe(true);
      expect((await store.get("p1", "run:r1"))?.rev).toBe("c");
    });

    it("GivenProposals_WhenStoredAndRead_ThenTheyComeBackWhole", async () => {
      const store = await make();
      await store.put("p1", "ticket:AI-7", chat("a", [proposal]), null);
      expect((await store.get("p1", "ticket:AI-7"))?.proposals).toEqual([proposal]);
    });

    it("GivenAStoredConversation_WhenPutNullWithItsRev_ThenItIsGone", async () => {
      const store = await make();
      await store.put("p1", "milestone:m1", chat("a"), null);
      expect(await store.put("p1", "milestone:m1", null, "a")).toBe(true);
      expect(await store.get("p1", "milestone:m1")).toBeNull();
    });
  });
}
