// Catch-ups (AI-522) are for repos older than a change: a new repo built from the starter and seed
// files must already count as done, or it gets a ticket for what its own templates do (AI-635).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new globalThis.URL("../../", import.meta.url));
const read = (p) => readFileSync(`${REPO}${p}`, "utf8");
const manifest = JSON.parse(read("platform/baseline/manifest.json"));
const { entries } = JSON.parse(read("platform/baseline/catch-up.json"));
const templateFor = new Map(
  [...manifest.starter, ...manifest.seed, ...manifest.managed].map((f) => [f.path, f.from]),
);

describe("catch-ups against a new repo's templates", () => {
  for (const e of entries) {
    const checks = e.doneIf.filter((c) => templateFor.has(c.path));
    if (checks.length === 0) continue;
    it(`a new repo already satisfies ${e.id}`, () => {
      const holds = checks.some(
        (c) => c.contains === undefined || read(templateFor.get(c.path)).includes(c.contains),
      );
      expect(holds).toBe(true);
    });
  }
});
