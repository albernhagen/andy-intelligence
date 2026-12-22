import type { Timestamp } from "@google-cloud/firestore";
import { codeEventLogContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import {
  CODE_HOST_EVENT_RETENTION_MS,
  CODE_HOST_EVENT_TTL_FIELD,
  FirestoreCodeEventLog,
} from "./code-event-log";
import { collections, createFirestore } from "./firestore";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  codeEventLogContract("firestore (emulator)", async () => new FirestoreCodeEventLog(db));

  describe("FirestoreCodeEventLog (emulator)", () => {
    it("GivenADelivery_WhenRecorded_ThenTheTtlFieldIsItsReceiptPlusRetention", async () => {
      const deliveryId = crypto.randomUUID();
      const receivedAt = "2026-11-02T12:00:00.000Z";
      await new FirestoreCodeEventLog(db).record({
        kind: "pull_request",
        deliveryId,
        projectId: "ai",
        repo: "owner/repo",
        action: "opened",
        receivedAt,
        pullRequest: {
          number: 7,
          state: "open",
          draft: false,
          title: "Add thing",
          bodyFirstLine: "AI-7",
          fromFork: false,
          intoDefaultBranch: true,
          headRef: "m1.5/github-app",
          headSha: "abc123",
          baseRef: "main",
          url: "https://github.com/owner/repo/pull/7",
        },
      });
      const raw = (
        await db.collection(collections.codeHostEvents.path()).doc(deliveryId).get()
      ).data();
      const ttl = raw?.[CODE_HOST_EVENT_TTL_FIELD] as Timestamp | undefined;
      expect(ttl?.toMillis()).toBe(Date.parse(receivedAt) + CODE_HOST_EVENT_RETENTION_MS);
    });
  });
} else {
  describe("CodeEventLog contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
