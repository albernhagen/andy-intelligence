import { describe, expect, it } from "vitest";
import type { Ticket } from "../entities";
import { InMemoryWorkTracker } from "../fakes";
import type { StoredTicketSnapshot, TicketSnapshotStore } from "../ports/ticket-snapshots";

/** Text that doesn't compress much, the same every run (tests are deterministic). */
function noise(seed: number, length: number): string {
  let x = seed;
  let out = "";
  for (let i = 0; i < length; i++) {
    // xorshift32
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out += String.fromCharCode(97 + (x % 26));
  }
  return out;
}

async function tickets(n: number, bodyLength = 0): Promise<Ticket[]> {
  const tracker = new InMemoryWorkTracker(() => new Date("2026-12-13T10:00:00.000Z"));
  await tracker.createProject({ name: "AI", key: "AI" });
  const out: Ticket[] = [];
  for (let i = 0; i < n; i++) {
    const body = noise(i + 1, bodyLength);
    out.push(await tracker.createTicket("ai", { title: `T${i}`, body }, "andy"));
  }
  return out;
}

const snapshot = (projectId: string, list: Ticket[]): StoredTicketSnapshot => ({
  projectId,
  tickets: list,
  newest: list.length ? "2026-12-13T10:00:00.000Z" : "",
  fullReadAt: "2026-12-13T10:00:00.000Z",
  savedAt: "2026-12-13T10:05:00.000Z",
});

/**
 * `make` must return an empty store. Run by the fake's test and the Firestore emulator suite,
 * which import it through `exports.gen.ts`; knip doesn't follow that git-ignored file.
 * @public
 */
export function ticketSnapshotStoreContract(
  name: string,
  make: () => Promise<TicketSnapshotStore>,
): void {
  describe(`TicketSnapshotStore contract: ${name}`, () => {
    it("GivenNothingStored_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("ai")).toBeNull();
    });

    it("GivenTwoProjectsStored_WhenRead_ThenEachGetsItsOwn", async () => {
      const store = await make();
      const ai = snapshot("ai", await tickets(3));
      const medi = snapshot("medi", []);
      await store.put(ai);
      await store.put(medi);
      expect(await store.get("ai")).toEqual(ai);
      expect(await store.get("medi")).toEqual(medi);
    });

    it("GivenAStoredSnapshot_WhenPutAgain_ThenReplaced", async () => {
      const store = await make();
      const list = await tickets(3);
      await store.put(snapshot("ai", list));
      await store.put(snapshot("ai", list.slice(0, 1)));
      expect((await store.get("ai"))?.tickets).toEqual(list.slice(0, 1));
    });

    it("GivenABigProject_WhenStoredAndRead_ThenEveryTicketComesBack", async () => {
      const store = await make();
      // About 2.4 MB of ticket text that compresses to well over 1 MB: more than one stored
      // part where parts are size-capped.
      const big = snapshot("ai", await tickets(600, 4_000));
      await store.put(big);
      expect(await store.get("ai")).toEqual(big);
      await store.put(snapshot("ai", big.tickets.slice(0, 2)));
      expect((await store.get("ai"))?.tickets).toHaveLength(2);
    });

    it("GivenAnInvalidSnapshot_WhenPut_ThenRejectedAndNothingStored", async () => {
      const store = await make();
      await expect(store.put({ ...snapshot("ai", []), savedAt: "soon" })).rejects.toThrow();
      expect(await store.get("ai")).toBeNull();
    });
  });
}
