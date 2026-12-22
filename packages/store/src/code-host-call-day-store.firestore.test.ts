import { codeHostCallDayStoreContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";
import {
  CODE_HOST_CALL_DAYS_COLLECTION,
  FirestoreCodeHostCallDayStore,
  callDayDocId,
} from "./code-host-call-day-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  codeHostCallDayStoreContract("firestore (emulator)", async () => {
    await db.recursiveDelete(db.collection(CODE_HOST_CALL_DAYS_COLLECTION));
    return new FirestoreCodeHostCallDayStore(db);
  });

  describe("FirestoreCodeHostCallDayStore (emulator)", () => {
    it("GivenAnAdd_WhenStored_ThenItExpires90DaysAfterItsDay", async () => {
      await db.recursiveDelete(db.collection(CODE_HOST_CALL_DAYS_COLLECTION));
      const day = "2026-12-01T00:00:00.000Z";
      await new FirestoreCodeHostCallDayStore(db).add([{ projectId: "ai", day, calls: 1 }]);
      const snap = await db
        .collection(CODE_HOST_CALL_DAYS_COLLECTION)
        .doc(callDayDocId("ai", day))
        .get();
      expect(snap.get("ttl").toDate().toISOString()).toBe("2027-03-01T00:00:00.000Z");
    });
  });
}

describe("callDayDocId", () => {
  it("GivenThePlatform_WhenNamed_ThenItCannotCollideWithAProject", () => {
    expect(callDayDocId(null, "2026-12-01T00:00:00.000Z")).toBe("-|2026-12-01T00%3A00%3A00.000Z");
    expect(callDayDocId("ai", "2026-12-01T00:00:00.000Z")).toMatch(/^ai\|/);
  });
});
