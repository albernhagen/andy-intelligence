import { RUN_LIST_READ_MAX, buildRun, type NewRun } from "@andy/contracts";
import { runStoreContract } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreRunStore } from "./run-store";

/**
 * Why the race cases get 30 s, not vitest's 5 s default (AI-71, measured 2026-11-09):
 * - Two transactions read one run, then both commit. The emulator holds the conflicting commits
 *   for ~2 s, then aborts one or both (both in 61 of 80 local races).
 * - `@google-cloud/firestore` retries an aborted transaction up to 5 attempts, waiting
 *   1 s, 1.5 s, 2.25 s, 3.4 s (each ±50% jitter) before attempts 2–5.
 * - One collision costs ~2.5–3.5 s (every race in CI). When both abort and their retries collide
 *   again, that is another ~2 s wait plus a longer backoff: up to ~7.8 s, past 5 s. Worst case over
 *   all 5 attempts is ~22 s (5 × 2 s waits + 12.2 s backoff), so 30 s still fails a real hang.
 * The time is the emulator's lock wait and the client's backoff, not the adapter's transaction,
 * which is one read and one write.
 */
const EMULATOR_RACE_TIMEOUT_MS = 30_000;

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  runStoreContract("firestore (emulator)", async () => new FirestoreRunStore(db), {
    raceTimeoutMs: EMULATOR_RACE_TIMEOUT_MS,
  });

  describe("FirestoreRunStore read cap (AI-1079)", () => {
    it("GivenMoreRunsThanTheCap_WhenListedForTheTicket_ThenTheCapIsReturnedAndAWarningLogged", async () => {
      const projectId = `cap${crypto.randomUUID().slice(0, 8)}`;
      const input: NewRun = {
        projectId,
        ticketId: "t1",
        step: "refine",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
        deadline: "2026-11-04T13:00:00.000Z",
        prompt: "Read the ticket.",
        maxTurns: 30,
      };
      // Written straight to the store in batches of 500 (Firestore's batch limit).
      for (let start = 0; start <= RUN_LIST_READ_MAX; start += 500) {
        const batch = db.batch();
        for (let i = start; i < Math.min(start + 500, RUN_LIST_READ_MAX + 1); i++) {
          const run = buildRun(input, `${projectId}-${i}`, new Date());
          batch.set(db.collection("runs").doc(run.id), run);
        }
        await batch.commit();
      }
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      const runs = await new FirestoreRunStore(db).listForTicket(projectId, "t1");

      expect(runs).toHaveLength(RUN_LIST_READ_MAX);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("reached its read cap"));
      log.mockRestore();
    }, 30_000);
  });
} else {
  describe("RunStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
