import { describe, expect, it } from "vitest";
import type { CatchUpRecord, CatchUpState } from "../entities/catch-ups";
import type { CatchUpLedger } from "../ports/catch-ups";
import { InMemoryCatchUpLedger } from "./catch-ups";

// The same cases run against Firestore in packages/store (catch-up-ledger.firestore.test.ts).
const rec = (entryId: string): CatchUpRecord => ({
  entryId,
  ticketId: null,
  ticketKey: null,
  startedBy: "auto",
  at: "2026-12-04T10:00:00.000Z",
});

interface CatchUpLedgerContractOptions {
  /** Timeout (ms) for the case that races updates; see `NotifyLedgerContractOptions`. */
  raceTimeoutMs?: number;
}

/** `make` must return a ledger with nothing stored. */
function catchUpLedgerContract(
  name: string,
  make: () => Promise<CatchUpLedger>,
  options: CatchUpLedgerContractOptions = {},
): void {
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`CatchUpLedger contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("p")).toBeNull();
    });

    it("GivenAnUpdate_WhenRead_ThenThatProjectsStateComesBackAndOthersStayEmpty", async () => {
      const ledger = await make();
      const state: CatchUpState = { records: [rec("e1")] };
      expect(await ledger.update("p", () => ({ state, result: "ok" }))).toBe("ok");
      expect(await ledger.get("p")).toEqual(state);
      expect(await ledger.get("q")).toBeNull();
    });

    itRaces("GivenConcurrentAppends_WhenAllFinish_ThenNoneIsLost", async () => {
      const ledger = await make();
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          ledger.update("p", (s) => ({
            state: { records: [...(s?.records ?? []), rec(`e${i}`)] },
            result: null,
          })),
        ),
      );
      expect((await ledger.get("p"))?.records).toHaveLength(5);
    });

    it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
      const ledger = await make();
      await ledger.update("p", () => ({ state: { records: [rec("e1")] }, result: null }));
      await expect(
        ledger.update("p", () => ({ state: { records: [{ ...rec("") }] }, result: null })),
      ).rejects.toThrow();
      expect((await ledger.get("p"))?.records).toEqual([rec("e1")]);
    });
  });
}

catchUpLedgerContract("in-memory", async () => new InMemoryCatchUpLedger());
