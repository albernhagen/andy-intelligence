import type { DependencyBump, DependencyBumpLedger, DependencyBumpState } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { FirestoreDependencyBumpLedger } from "./dependency-bump-ledger";
import { createFirestore } from "./firestore";

// The in-memory fake runs the same cases (packages/contracts/src/fakes/dependency-bumps.test.ts).
const bump = (groupId: string): DependencyBump => ({
  groupId,
  fixVersion: "1.2.3",
  ticketId: null,
  ticketKey: null,
  startedBy: "auto",
  at: "2026-12-04T10:00:00.000Z",
});

interface DependencyBumpLedgerContractOptions {
  /** Timeout (ms) for the case that races updates; see `NotifyLedgerContractOptions`. */
  raceTimeoutMs?: number;
}

/** `make` must return a ledger with nothing stored. */
function dependencyBumpLedgerContract(
  name: string,
  make: () => Promise<DependencyBumpLedger>,
  options: DependencyBumpLedgerContractOptions = {},
): void {
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`DependencyBumpLedger contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("p")).toBeNull();
    });

    it("GivenAnUpdate_WhenRead_ThenThatProjectsStateComesBackAndOthersStayEmpty", async () => {
      const ledger = await make();
      const state: DependencyBumpState = { bumps: [bump("g1")] };
      expect(await ledger.update("p", () => ({ state, result: "ok" }))).toBe("ok");
      expect(await ledger.get("p")).toEqual(state);
      expect(await ledger.get("q")).toBeNull();
    });

    itRaces("GivenConcurrentAppends_WhenAllFinish_ThenNoneIsLost", async () => {
      const ledger = await make();
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          ledger.update("p", (s) => ({
            state: { bumps: [...(s?.bumps ?? []), bump(`g${i}`)] },
            result: null,
          })),
        ),
      );
      expect((await ledger.get("p"))?.bumps).toHaveLength(5);
    });

    it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
      const ledger = await make();
      await ledger.update("p", () => ({ state: { bumps: [bump("g1")] }, result: null }));
      await expect(
        ledger.update("p", () => ({ state: { bumps: [{ ...bump("") }] }, result: null })),
      ).rejects.toThrow();
      expect((await ledger.get("p"))?.bumps).toEqual([bump("g1")]);
    });
  });
}

// Runs only against the Firestore emulator: `pnpm test:firestore` (ADR-0048). Racing updates of
// one document get 30 s, as in `notify-ledger.firestore.test.ts` (AI-138).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  dependencyBumpLedgerContract(
    "firestore (emulator)",
    async () => new FirestoreDependencyBumpLedger(db, `dependencyBumps-${crypto.randomUUID()}`),
    { raceTimeoutMs: 30_000 },
  );
} else {
  describe("DependencyBumpLedger contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
