import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createFirestore } from "./firestore";
import {
  billedReads,
  collectionOf,
  countFirestoreReads,
  stopCountingFirestoreReads,
} from "./read-count";

// AI-710: every read path the stores use counts its billed documents once. Runs only against
// the Firestore emulator: `pnpm test:firestore` (ADR-0048).
if (process.env.FIRESTORE_EMULATOR_HOST) {
  describe("Firestore read count (AI-710)", () => {
    const db = createFirestore("demo-andy-intelligence");
    const coll = db.collection("readCountTest");
    const counted: number[] = [];
    const reads = async (fn: () => Promise<unknown>) => {
      counted.length = 0;
      countFirestoreReads(db, (n) => counted.push(n));
      await fn();
      return counted.reduce((a, b) => a + b, 0);
    };
    afterAll(() => stopCountingFirestoreReads());

    it("GivenThreeDocs_WhenReadEveryWay_ThenEachCountsItsBilledDocumentsOnce", async () => {
      await Promise.all(["a", "b", "c"].map((id) => coll.doc(id).set({ n: 1 })));
      expect(await reads(() => coll.doc("a").get())).toBe(1);
      expect(await reads(() => coll.doc("missing").get())).toBe(1);
      expect(await reads(() => coll.get())).toBe(3);
      expect(await reads(() => coll.where("n", "==", 2).get())).toBe(1);
      expect(await reads(() => db.getAll(coll.doc("a"), coll.doc("b")))).toBe(2);
      expect(await reads(() => coll.count().get())).toBe(1);
      expect(
        await reads(() =>
          db.runTransaction(async (tx) => {
            await tx.get(coll.doc("a"));
            await tx.get(coll.where("n", "==", 1));
            await tx.getAll(coll.doc("b"), coll.doc("c"));
            tx.set(coll.doc("d"), { n: 2 });
          }),
        ),
      ).toBe(1 + 3 + 2);
      // Writes read nothing.
      expect(await reads(() => coll.doc("e").set({ n: 3 }))).toBe(0);
    });

    it("GivenEachReadPath_WhenCounted_ThenItNamesTheCollectionRead", async () => {
      const names: string[] = [];
      countFirestoreReads(db, (_, c) => names.push(c));
      await coll.doc("a").get();
      await coll.where("n", "==", 1).get();
      await coll.count().get();
      await db.getAll(coll.doc("a"));
      await db.collection("p").doc("x").collection("events").get();
      await db.runTransaction(async (tx) => {
        await tx.get(coll.doc("a"));
        await tx.get(coll.where("n", "==", 1));
      });
      expect(names).toEqual(Array(7).fill("readCountTest").fill("events", 4, 5));
    });
  });
} else {
  describe("Firestore read count (AI-710): firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}

describe("billed reads (AI-710)", () => {
  it("GivenEachResultShape_WhenBilled_ThenItCountsAsFirestoreBillsIt", () => {
    expect(billedReads([{}, {}, {}])).toBe(3);
    expect(billedReads([])).toBe(1);
    expect(billedReads({ docs: [{}, {}], size: 2 })).toBe(2);
    expect(billedReads({ docs: [], size: 0 })).toBe(1);
    expect(billedReads({ exists: false, data: () => undefined })).toBe(1);
    expect(billedReads({ data: () => ({ count: 2500 }) })).toBe(3);
    expect(billedReads({ data: () => ({ count: 0 }) })).toBe(1);
  });
});

describe("collection of a read (AI-875)", () => {
  it("GivenSdkShapes_WhenNamed_ThenTheCollectionIdOrAQuestionMark", () => {
    expect(collectionOf({ _queryOptions: { collectionId: "tickets" } }, [])).toBe("tickets");
    expect(collectionOf({ _query: { _queryOptions: { collectionId: "runs" } } }, [])).toBe("runs");
    expect(collectionOf({}, [{ parent: { id: "projects" } }])).toBe("projects");
    expect(collectionOf(undefined, [])).toBe("?");
  });
});

describe("uncounted read calls (AI-710)", () => {
  it("GivenEveryStore_WhenItsSourceIsChecked_ThenItReadsOnlyThroughTheCountedCalls", () => {
    // Streams, listeners, document listings and recursive deletes bill reads the patch in read-count.ts misses.
    const dir = import.meta.dirname;
    const uncounted = /\.(stream|onSnapshot|listDocuments|listCollections|recursiveDelete)\(/;
    const offenders = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
      .filter((f) => uncounted.test(readFileSync(join(dir, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
