import { describe, expect, it } from "vitest";
import type { BaselineConfig } from "@andy/contracts";
import { FirestoreBaselineConfigStore } from "./baseline-config-store";
import { createFirestore } from "./index";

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
      await store.put(config);
      expect(await store.get("medi")).toEqual(config);
    });

    it("Given a stored config_When put again_Then the new one replaces it", async () => {
      const store = await fresh();
      await store.put(config);
      await store.put({ ...config, items: {}, autoUpdatePausedUntil: null });
      expect(await store.get("medi")).toEqual({
        ...config,
        items: {},
        autoUpdatePausedUntil: null,
      });
    });
  });
} else {
  describe("FirestoreBaselineConfigStore: firestore", () => {
    it.skip("needs the emulator: pnpm test:firestore", () => {});
  });
}
