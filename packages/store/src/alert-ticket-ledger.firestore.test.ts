import type { AlertTicketLedger, AlertTicketRecord } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { FirestoreAlertTicketLedger } from "./alert-ticket-ledger";
import { createFirestore } from "./firestore";

// The in-memory fake runs the same cases (packages/contracts/src/fakes/alert-tickets.test.ts).
const rec = (policy: string): AlertTicketRecord => ({
  policy,
  ticketId: null,
  ticketKey: null,
  at: "2026-12-29T10:00:00.000Z",
});

function alertTicketLedgerContract(name: string, make: () => Promise<AlertTicketLedger>): void {
  describe(`AlertTicketLedger contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("p")).toBeNull();
    });

    it("GivenAnUpdate_WhenRead_ThenThatProjectsStateComesBackAndOthersStayEmpty", async () => {
      const ledger = await make();
      expect(await ledger.update("p", () => ({ state: { records: [rec("a")] }, result: 1 }))).toBe(
        1,
      );
      expect(await ledger.get("p")).toEqual({ records: [rec("a")] });
      expect(await ledger.get("q")).toBeNull();
    });

    it("GivenConcurrentAppends_WhenAllFinish_ThenNoneIsLost", async () => {
      const ledger = await make();
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          ledger.update("p", (s) => ({
            state: { records: [...(s?.records ?? []), rec(`a${i}`)] },
            result: null,
          })),
        ),
      );
      expect((await ledger.get("p"))?.records).toHaveLength(5);
    }, 30_000);

    it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
      const ledger = await make();
      await ledger.update("p", () => ({ state: { records: [rec("a")] }, result: null }));
      await expect(
        ledger.update("p", () => ({ state: { records: [rec("")] }, result: null })),
      ).rejects.toThrow();
      expect((await ledger.get("p"))?.records).toEqual([rec("a")]);
    });
  });
}

// Runs only against the Firestore emulator: `pnpm test:firestore` (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  alertTicketLedgerContract(
    "firestore (emulator)",
    async () => new FirestoreAlertTicketLedger(db, `alertTickets-${crypto.randomUUID()}`),
  );
} else {
  describe("AlertTicketLedger contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
