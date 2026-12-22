import type { AutopilotAction, AutopilotLog, AutopilotLogState } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { FirestoreAutopilotLog } from "./autopilot-log";
import { createFirestore } from "./firestore";

// The in-memory fake runs the same cases (packages/contracts/src/fakes/autopilot.test.ts).
const act = (id: string): AutopilotAction => ({
  id,
  projectId: "p",
  kind: "reject_config_change",
  subject: { type: "config_change", id: `c-${id}`, title: "Review lesson: edge-case" },
  reason: "Too generic",
  at: "2026-12-10T10:00:00.000Z",
  pullRequest: null,
  undoneAt: null,
  undoneBy: null,
});

interface AutopilotLogContractOptions {
  /** Timeout (ms) for the case that races updates; see `NotifyLedgerContractOptions`. */
  raceTimeoutMs?: number;
}

/** `make` must return a log with nothing stored. */
function autopilotLogContract(
  name: string,
  make: () => Promise<AutopilotLog>,
  options: AutopilotLogContractOptions = {},
): void {
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`AutopilotLog contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("p")).toBeNull();
    });

    it("GivenAnUpdate_WhenRead_ThenThatProjectsLogComesBackAndOthersStayEmpty", async () => {
      const log = await make();
      const state: AutopilotLogState = { actions: [act("a1")] };
      expect(await log.update("p", () => ({ state, result: "ok" }))).toBe("ok");
      expect(await log.get("p")).toEqual(state);
      expect(await log.get("q")).toBeNull();
    });

    itRaces("GivenConcurrentAppends_WhenAllFinish_ThenNoneIsLost", async () => {
      const log = await make();
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          log.update("p", (s) => ({
            state: { actions: [...(s?.actions ?? []), act(`a${i}`)] },
            result: null,
          })),
        ),
      );
      expect((await log.get("p"))?.actions).toHaveLength(5);
    });

    it("GivenAnInvalidState_WhenUpdated_ThenRejectedAndNothingChanges", async () => {
      const log = await make();
      await log.update("p", () => ({ state: { actions: [act("a1")] }, result: null }));
      await expect(
        log.update("p", () => ({ state: { actions: [{ ...act("a2"), id: "" }] }, result: null })),
      ).rejects.toThrow();
      expect((await log.get("p"))?.actions).toEqual([act("a1")]);
    });
  });
}

// Runs only against the Firestore emulator: `pnpm test:firestore` (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  autopilotLogContract(
    "firestore (emulator)",
    async () => new FirestoreAutopilotLog(db, `autopilot-${crypto.randomUUID()}`),
    { raceTimeoutMs: 30_000 },
  );
} else {
  describe("AutopilotLog contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
