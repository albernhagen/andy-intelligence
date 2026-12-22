import { liveSignalsContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreLiveSignals } from "./live-signals";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  liveSignalsContract("firestore (emulator)", async () => {
    for (const path of ["liveSignals", "liveSignalReaders"]) {
      const existing = await db.collection(path).get();
      await Promise.all(existing.docs.map((d) => d.ref.delete()));
    }
    return new FirestoreLiveSignals(db);
  });
} else {
  describe("LiveSignals contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
