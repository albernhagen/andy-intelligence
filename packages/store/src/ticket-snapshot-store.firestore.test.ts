import { ticketSnapshotStoreContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";
import { FirestoreTicketSnapshotStore, TICKET_SNAPSHOTS_COLLECTION } from "./ticket-snapshot-store";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  const clear = async () => {
    const heads = await db.collection(TICKET_SNAPSHOTS_COLLECTION).get();
    for (const head of heads.docs) {
      for (const part of (await head.ref.collection("parts").get()).docs) await part.ref.delete();
      await head.ref.delete();
    }
  };
  ticketSnapshotStoreContract("firestore (emulator)", async () => {
    await clear();
    return new FirestoreTicketSnapshotStore(db);
  });

  describe("FirestoreTicketSnapshotStore (emulator)", () => {
    const snapshot = {
      projectId: "ai",
      tickets: [],
      newest: "" as const,
      fullReadAt: "2026-12-13T10:00:00.000Z",
      savedAt: "2026-12-13T10:00:00.000Z",
    };

    it("GivenAHeadThatNoLongerParses_WhenRead_ThenItReadsAsMissing", async () => {
      await clear();
      await db.collection(TICKET_SNAPSHOTS_COLLECTION).doc("ai").set({ old: true });
      expect(await new FirestoreTicketSnapshotStore(db).get("ai")).toBeNull();
    });

    it("GivenAMissingPart_WhenRead_ThenItReadsAsMissing", async () => {
      await clear();
      const store = new FirestoreTicketSnapshotStore(db, () => "g1");
      await store.put(snapshot);
      await db
        .collection(TICKET_SNAPSHOTS_COLLECTION)
        .doc("ai")
        .collection("parts")
        .doc("g1-0")
        .delete();
      expect(await store.get("ai")).toBeNull();
    });

    it("GivenTwoInstancesStoringAtOnce_WhenBothCommit_ThenOnlyTheHeadsPartsRemain", async () => {
      await clear();
      let n = 0;
      const store = new FirestoreTicketSnapshotStore(db, () => `g${++n}`);
      await store.put(snapshot);
      await Promise.all([store.put(snapshot), store.put(snapshot), store.put(snapshot)]);
      const head = (await db.collection(TICKET_SNAPSHOTS_COLLECTION).doc("ai").get()).data();
      const parts = await db
        .collection(TICKET_SNAPSHOTS_COLLECTION)
        .doc("ai")
        .collection("parts")
        .get();
      expect(parts.docs.map((d) => d.id)).toEqual([`${String(head?.generation)}-0`]);
    });

    it("GivenAStoreUnderWay_WhenReadAtTheSameTime_ThenTheReadGetsAWholeSnapshot", async () => {
      await clear();
      let n = 0;
      const store = new FirestoreTicketSnapshotStore(db, () => `g${++n}`);
      await store.put(snapshot);
      for (let i = 0; i < 5; i++) {
        const [, read] = await Promise.all([store.put(snapshot), store.get("ai")]);
        expect(read).toEqual(snapshot);
      }
    });

    it("GivenAReplacedSnapshot_WhenStored_ThenTheOldPartsAreGone", async () => {
      await clear();
      let n = 0;
      const store = new FirestoreTicketSnapshotStore(db, () => `g${++n}`);
      await store.put(snapshot);
      await store.put(snapshot);
      const parts = await db
        .collection(TICKET_SNAPSHOTS_COLLECTION)
        .doc("ai")
        .collection("parts")
        .get();
      expect(parts.docs.map((d) => d.id)).toEqual(["g2-0"]);
    });
  });
} else {
  describe("TicketSnapshotStore contract: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
