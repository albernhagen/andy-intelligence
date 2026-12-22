import type { AgentTokenSyncState } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { FirestoreAgentTokenSyncLedger } from "./agent-token-store";
import { createFirestore } from "./firestore";

// Runs only against the Firestore emulator (`pnpm test:firestore`, CI's `firestore-suite`,
// ADR-0048). The in-memory fake runs the same cases (contracts/src/fakes/agent-token.test.ts).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  const make = () => new FirestoreAgentTokenSyncLedger(db, crypto.randomUUID());
  const state: AgentTokenSyncState = {
    token: "stored",
    version: "1",
    checkedAt: "2026-12-05T10:00:00.000Z",
    repos: [
      {
        repo: "albernhagen/widgets",
        version: "1",
        at: "2026-12-05T10:00:00.000Z",
        written: false,
        problem: "secrets_permission",
        detail: null,
      },
    ],
  };

  describe("FirestoreAgentTokenSyncLedger", () => {
    it("GivenNothing_WhenRead_ThenNull_AndAfterPut_ThenTheState", async () => {
      const ledger = make();
      expect(await ledger.get()).toBeNull();
      await ledger.put(state);
      expect(await ledger.get()).toEqual(state);
    });

    it("GivenAnInvalidState_WhenPut_ThenRejected", async () => {
      const ledger = make();
      await expect(ledger.put({ ...state, version: "v1" })).rejects.toThrow();
      expect(await ledger.get()).toBeNull();
    });
  });
} else {
  describe("FirestoreAgentTokenSyncLedger", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
