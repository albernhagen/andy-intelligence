import { describe, expect, it } from "vitest";
import type { LiveSignals } from "../ports/live-signals";

/** `make` must return a store with no signals and no readers in it. */
export function liveSignalsContract(name: string, make: () => Promise<LiveSignals>): void {
  describe(`LiveSignals contract: ${name}`, () => {
    it("GivenNoPublish_WhenRead_ThenNull", async () => {
      expect(await (await make()).get("ai")).toBeNull();
    });

    it("GivenPublishes_WhenRead_ThenVersionCountsEachPerProject", async () => {
      const signals = await make();
      await signals.publish("ai");
      await signals.publish("ai");
      await signals.publish("ops");
      expect((await signals.get("ai"))?.version).toBe(2);
      expect((await signals.get("ops"))?.version).toBe(1);
    });

    it("GivenConcurrentPublishes_WhenRead_ThenNoneIsLost", async () => {
      const signals = await make();
      await Promise.all(Array.from({ length: 5 }, () => signals.publish("ai")));
      expect((await signals.get("ai"))?.version).toBe(5);
    });

    it("GivenReaders_WhenPublished_ThenSignalHoldsOnlyVersionAndReaderUids", async () => {
      const signals = await make();
      await signals.updateReaders(() => ({ u2: "b@example.com", u1: "a@example.com" }));
      await signals.publish("ai");
      expect(await signals.get("ai")).toEqual({ version: 1, readers: ["u1", "u2"] });
    });

    it("GivenExistingSignals_WhenReadersChange_ThenEverySignalGetsThemAndKeepsItsVersion", async () => {
      const signals = await make();
      await signals.publish("ai");
      await signals.publish("ops");
      expect(await signals.updateReaders(() => ({ u1: "a@example.com" }))).toBe(true);
      expect(await signals.get("ai")).toEqual({ version: 1, readers: ["u1"] });
      expect(await signals.get("ops")).toEqual({ version: 1, readers: ["u1"] });
    });

    it("GivenNoChange_WhenReadersUpdated_ThenFalseAndSignalsUntouched", async () => {
      const signals = await make();
      await signals.updateReaders(() => ({ u1: "a@example.com" }));
      await signals.publish("ai");
      let seen: unknown = null;
      const changed = await signals.updateReaders((current) => {
        seen = current;
        return null;
      });
      expect(changed).toBe(false);
      expect(seen).toEqual({ u1: "a@example.com" });
      expect(await signals.get("ai")).toEqual({ version: 1, readers: ["u1"] });
    });
  });
}
