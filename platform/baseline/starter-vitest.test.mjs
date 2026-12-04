// The starter's vitest config (AI-513): test files share a module graph, and a file that mocks a
// module is found by the config's own scan and runs in the `unit-isolated` project instead.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new globalThis.URL("../../", import.meta.url));

describe("starter vitest config", () => {
  it("runs a mocking test file in unit-isolated and the rest in unit", () => {
    const dir = mkdtempSync(join(tmpdir(), "starter-vitest-"));
    cpSync(join(REPO, "template/starter/vitest.config.ts"), join(dir, "vitest.config.ts"));
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"));
    cpSync(join(REPO, "template/starter/src"), join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/mocked.test.ts"),
      [
        'import { expect, it, vi } from "vitest";',
        'vi.mock("node:os", () => ({ hostname: () => "mocked" }));',
        'it("mocks", async () => expect((await import("node:os")).hostname()).toBe("mocked"));',
      ].join("\n"),
    );
    const r = spawnSync(join(REPO, "node_modules/.bin/vitest"), ["list"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, VITEST: "", VITEST_POOL_ID: "", VITEST_WORKER_ID: "" },
    });
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split("\n");
    expect(lines.filter((l) => l.includes("src/mocked.test.ts"))).toEqual([
      "[unit-isolated] src/mocked.test.ts > mocks",
    ]);
    expect(lines.some((l) => l.startsWith("[unit] src/index.test.ts"))).toBe(true);
    expect(lines.some((l) => l.startsWith("[unit] src/mocked.test.ts"))).toBe(false);
  }, 60_000);
});
