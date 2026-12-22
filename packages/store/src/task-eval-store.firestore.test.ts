import { taskEvalStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { collections, createFirestore } from "./firestore";
import { FirestoreTaskEvalStore } from "./task-eval-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  taskEvalStoreContract("firestore (emulator)", async () => {
    const existing = await db.collection(collections.taskEvals.path()).get();
    await Promise.all(existing.docs.map((d) => d.ref.delete()));
    return new FirestoreTaskEvalStore(db);
  });
} else {
  describe("TaskEvalStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
