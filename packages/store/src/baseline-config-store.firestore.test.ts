import { describe, expect, it } from "vitest";
import type { BaselineConfig } from "@andy/contracts";
import { FirestoreBaselineConfigStore } from "./baseline-config-store";
import { createFirestore } from "./firestore";

// Runs only against the Firestore emulator: `pnpm test:firestore`, locally or in CI's
// `firestore-suite` job (ADR-0048).
const meta = { updatedAt: "2026-12-06T05:00:00.000Z", updatedBy: "user:andy" };
const config: BaselineConfig = {
  projectId: "medi",
  items: {
    ".github/workflows/e2e.yml": {
      state: "off",
      reason: "No UI yet",
      keptAtVersion: null,
      ...meta,
    },
    "eslint.preset.js": {
      state: "keep-local",
      reason: "Extra rules",
      keptAtVersion: "abc1234",
      ...meta,
    },
  },
  rules: {
    "protect-main/pull_request": { state: "off", reason: "Solo", keptAtVersion: null, ...meta },
  },
  catchUpSkips: { "ai-520": { reason: "Not used", ...meta } },
  autoUpdatePausedUntil: "2026-12-20T00:00:00.000Z",
  requiredChecks: ["check-go"],
  updatedAt: meta.updatedAt,
};

if (process.env.FIRESTORE_EMULATOR_HOST) {
  const db = createFirestore("demo-andy-intelligence");
  const fresh = async () => {
    const existing = await db.collection("baselineConfigs").get();
    await Promise.all(existing.docs.map((d) => d.ref.delete()));
    return new FirestoreBaselineConfigStore(db);
  };

  describe("FirestoreBaselineConfigStore", () => {
    it("Given no config_When get_Then null", async () => {
      expect(await (await fresh()).get("medi")).toBeNull();
    });

    it("Given paths with dots and slashes as keys_When stored_Then they read back as written", async () => {
      const store = await fresh();
      await store.put(config, null);
      expect(await store.get("medi")).toEqual(config);
    });

    it("Given a stored config_When put again_Then the new one replaces it", async () => {
      const store = await fresh();
      await store.put(config, null);
      const later = { ...config, items: {}, updatedAt: "2026-12-06T06:00:00.000Z" };
      await store.put(later, config.updatedAt);
      expect(await store.get("medi")).toEqual(later);
    });

    it("Given an edit from a stale read_When put_Then it is a conflict and the stored one stays", async () => {
      const store = await fresh();
      await store.put(config, null);
      await store.put({ ...config, updatedAt: "2026-12-06T06:00:00.000Z" }, config.updatedAt);
      await expect(
        store.put(
          { ...config, items: {}, updatedAt: "2026-12-06T06:01:00.000Z" },
          config.updatedAt,
        ),
      ).rejects.toThrow(/changed/);
      expect((await store.get("medi"))?.items).toEqual(config.items);
    });
  });
} else {
  describe("FirestoreBaselineConfigStore: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
