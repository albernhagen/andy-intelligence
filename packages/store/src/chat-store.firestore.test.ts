import { itemChatStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { FirestoreItemChatStore } from "./chat-store";
import { collections, createFirestore } from "./firestore";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  itemChatStoreContract("firestore (emulator)", async () => {
    for (const projectId of ["p1", "p2"]) {
      const existing = await db.collection(collections.chats.path(projectId)).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreItemChatStore(db);
  });
} else {
  describe("ItemChatStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
