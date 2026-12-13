// AI-426: the baseline pre-push `test` step must not fail in a shallow clone, where origin/main
// exists but shares no fetched merge base with HEAD. It runs the real script from lefthook.yml in
// throwaway repos, with `pnpm` stubbed to record what it was asked to run.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const lefthook = readFileSync(path.join(ROOT, "lefthook.yml"), "utf8");

function testScript() {
  const lines = lefthook.split("\n");
  const start = lines.findIndex((l) => /^ {4}test:$/.test(l));
  const body = [];
  for (const l of lines.slice(start + 2)) {
    if (l.trim() !== "" && !l.startsWith("        ")) break;
    body.push(l.slice(8));
  }
  return body.join("\n");
}

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function setup(shallow) {
  const dir = mkdtempSync(path.join(tmpdir(), "prepush-"));
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(path.join(origin, "a.txt"), "1");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "one");
  writeFileSync(path.join(origin, "a.txt"), "2");
  git(origin, "commit", "-qam", "two");
  const clone = path.join(dir, "clone");
  git(dir, "clone", "-q", ...(shallow ? ["--depth", "1"] : []), `file://${origin}`, clone);
  // A local commit on top, as when an agent session pushes a branch.
  writeFileSync(path.join(clone, "b.txt"), "x");
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "local");
  if (shallow) {
    // Fetch main again at depth 1 after origin moves: origin/main and HEAD share no fetched base.
    writeFileSync(path.join(origin, "a.txt"), "3");
    git(origin, "commit", "-qam", "three");
    git(clone, "fetch", "-q", "--depth", "1", "origin", "main");
  }
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\necho "pnpm $*" >> "${log}"\n`);
  chmodSync(path.join(bin, "pnpm"), 0o755);
  return { clone, bin, log };
}

function run(shallow) {
  const { clone, bin, log } = setup(shallow);
  execFileSync("sh", ["-c", testScript()], {
    cwd: clone,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    stdio: "ignore",
  });
  return readFileSync(log, "utf8");
}

describe("baseline pre-push test step", () => {
  it("runs only changed tests when origin/main has a merge base", () => {
    expect(run(false)).toContain("vitest run --changed origin/main");
  });

  it("falls back to the full capped suite when there is no merge base (shallow clone)", () => {
    const calls = run(true);
    expect(calls).not.toContain("--changed");
    expect(calls).toContain("pnpm test --maxWorkers=25%");
  });
});
