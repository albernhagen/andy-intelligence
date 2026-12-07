import { dashboardDayStoreContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { createFirestore } from "./index";
import {
  DASHBOARD_DAYS_COLLECTION,
  FirestoreDashboardDayStore,
  dayDocId,
} from "./dashboard-day-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  dashboardDayStoreContract("firestore (emulator)", async () => {
    await db.recursiveDelete(db.collection(DASHBOARD_DAYS_COLLECTION));
    return new FirestoreDashboardDayStore(db);
  });

  describe("FirestoreDashboardDayStore (emulator)", () => {
    it("GivenARecordThatNoLongerParses_WhenListed_ThenItReadsAsMissing", async () => {
      await db.recursiveDelete(db.collection(DASHBOARD_DAYS_COLLECTION));
      const day = "2026-12-01T00:00:00.000Z";
      await db.collection(DASHBOARD_DAYS_COLLECTION).doc(dayDocId("ai", day)).set({ old: true });
      expect(await new FirestoreDashboardDayStore(db).list("ai", [day])).toEqual([]);
    });
  });
} else {
  describe("DashboardDayStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
