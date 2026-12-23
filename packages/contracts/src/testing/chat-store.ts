import { describe, expect, it } from "vitest";
import type { StoredChat } from "../entities/stored-chat";
import type { ItemChatStore } from "../ports/chat-store";

const chat = (rev: string): StoredChat => ({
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

    it("GivenAStoredConversation_WhenPutNullWithItsRev_ThenItIsGone", async () => {
      const store = await make();
      await store.put("p1", "milestone:m1", chat("a"), null);
      expect(await store.put("p1", "milestone:m1", null, "a")).toBe(true);
      expect(await store.get("p1", "milestone:m1")).toBeNull();
    });
  });
}
