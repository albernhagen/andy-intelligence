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

// A check against a new repo: its file comes from a template (else the repo has no such file).
const holds = (c) =>
  templateFor.has(c.path) &&
  (c.contains === undefined || read(templateFor.get(c.path)).includes(c.contains));

describe("catch-ups against a new repo's templates", () => {
  for (const e of entries) {
    // appliesIf: any check holds, empty means every repo; a new repo it skips needs nothing.
    const applies = e.appliesIf.length === 0 || e.appliesIf.some(holds);
    if (!applies || !e.doneIf.some((c) => templateFor.has(c.path))) continue;
    it(`a new repo already satisfies ${e.id}`, () => {
      expect(e.doneIf.some(holds)).toBe(true);
    });
  }
});
