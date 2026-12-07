import { dashboardDayStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./index";
import { DASHBOARD_DAYS_COLLECTION, FirestoreDashboardDayStore } from "./dashboard-day-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  dashboardDayStoreContract("firestore (emulator)", async () => {
    await db.recursiveDelete(db.collection(DASHBOARD_DAYS_COLLECTION));
    return new FirestoreDashboardDayStore(db);
  });
} else {
  describe("DashboardDayStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
