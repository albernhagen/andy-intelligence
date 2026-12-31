// A new project's first commit runs its own lint over every file it was just given, with no
// suppressions (AI-1467: eslint.preset.js breaks the function limits the starter turns on, hidden
// here by this repo's eslint-suppressions.json, so every new project stopped at its first commit).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DEPLOY_KINDS, mergeLines, renderFiles } from "./files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");
const dirs = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The files `files` writes to an empty repo, on disk, with this repo's installed packages. */
function newProject(deployKind) {
  const r = renderFiles(JSON.parse(read("platform/baseline/manifest.json")), read, {
    sha: "0123456789abcdef0123456789abcdef01234567",
    ref: "v1.0.0",
    deployKind,
    environments: "prod-only",
  });
  const dir = mkdtempSync(path.join(tmpdir(), "new-project-"));
  dirs.push(dir);
  const lines = r.lines.map((f) => ({ path: f.path, content: mergeLines("", f.lines) }));
  for (const f of [...r.managed, ...lines, ...r.seed, ...r.starter]) {
    const target = path.join(dir, f.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, f.content);
  }
  symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}

describe("a new project's own lint", () => {
  it.each(DEPLOY_KINDS)(
    "Given%s_WhenLinted_ThenNoProblems",
    (deployKind) => {
      const r = spawnSync(path.join(ROOT, "node_modules/.bin/eslint"), ["."], {
        cwd: newProject(deployKind),
        encoding: "utf8",
      });
      expect(`${r.stdout}${r.stderr}`).toBe("");
      expect(r.status).toBe(0);
    },
    60_000,
  );
});
