import { stageMoveStoreContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";
import {
  FirestoreStageMoveStore,
  STAGE_MOVES_COLLECTION,
  stageMovesDocId,
} from "./stage-move-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  stageMoveStoreContract("firestore (emulator)", async () => {
    await db.recursiveDelete(db.collection(STAGE_MOVES_COLLECTION));
    return new FirestoreStageMoveStore(db);
  });

  describe("FirestoreStageMoveStore (emulator)", () => {
    it("GivenARecordThatNoLongerParses_WhenRead_ThenItReadsAsMissing", async () => {
      await db.recursiveDelete(db.collection(STAGE_MOVES_COLLECTION));
      await db
        .collection(STAGE_MOVES_COLLECTION)
        .doc(stageMovesDocId("ai", "t1"))
        .set({ old: true });
      expect(await new FirestoreStageMoveStore(db).get("ai", ["t1"])).toEqual([]);
    });
  });
} else {
  describe("StageMoveStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
