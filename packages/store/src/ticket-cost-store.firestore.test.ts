import { ticketCostStoreContract } from "@andy/contracts/testing";
import { describe, it } from "vitest";
import { createFirestore } from "./firestore";
import {
  FirestoreTicketCostStore,
  TICKET_COSTS_COLLECTION,
  TICKET_COST_BUILDS_COLLECTION,
} from "./ticket-cost-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  ticketCostStoreContract("firestore (emulator)", async (now) => {
    await db.recursiveDelete(db.collection(TICKET_COSTS_COLLECTION));
    await db.recursiveDelete(db.collection(TICKET_COST_BUILDS_COLLECTION));
    return new FirestoreTicketCostStore(db, now);
  });
} else {
  describe("TicketCostStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
