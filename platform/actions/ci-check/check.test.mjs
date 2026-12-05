// The required `check` gate's own shell (AI-554): platform/actions/ci-check/check.sh, run as written
// with a fake pnpm and node, so a failed piece can never pass.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new globalThis.URL("./check.sh", import.meta.url));

/** Runs check.sh with PART; `fail` names the pnpm scripts that exit 1. */
function check(part, fail = []) {
  const dir = mkdtempSync(join(tmpdir(), "ci-check-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const fake = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    "pnpm",
    `echo "pnpm $*" >> "${dir}/calls"; for f in ${fail.join(" ")}; do [ "$1" = "$f" ] && { echo "$f broke"; exit 1; }; done; exit 0`,
  );
  fake("node", `echo "node $*" >> "${dir}/calls"; exit 0`);
  const out = join(dir, "out");
  writeFileSync(out, "");
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      PART: part,
      REPORT: "",
      SCRIPTS: join(dir, "scripts"),
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: out,
    },
  });
  let calls = "";
  try {
    calls = readFileSync(join(dir, "calls"), "utf8");
  } catch {
    // Nothing ran.
  }
  return { status: r.status, stdout: r.stdout, calls, output: readFileSync(out, "utf8") };
}

describe("check.sh", () => {
  it("runs every piece and passes when all pass", () => {
    const r = check("all");
    expect(r.status).toBe(0);
    for (const s of ["lint", "typecheck", "test --coverage", "build"])
      expect(r.calls).toContain(`pnpm ${s}`);
    expect(r.output).toContain("tested=true");
    expect(r.stdout).toContain("check: lint typecheck test build passed.");
  });

  it("fails naming each piece that failed, and still prints every log", () => {
    const r = check("all", ["lint", "build"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("::error title=check::lint failed");
    expect(r.stdout).toContain("::error title=check::build failed");
    expect(r.stdout).not.toContain("typecheck failed");
    expect(r.stdout).toContain("lint broke");
    expect(r.stdout).toMatch(/::group::typecheck \(passed/);
  });

  it("fails when the only piece fails", () => {
    for (const piece of ["lint", "typecheck", "test", "build"]) {
      const r = check(piece, [piece]);
      expect(r.status, piece).toBe(1);
      expect(r.stdout).toContain(`${piece} failed`);
    }
  });

  it("runs one piece alone, and says tested only for test", () => {
    const r = check("typecheck");
    expect(r.status).toBe(0);
    expect(r.calls).toContain("pnpm typecheck");
    expect(r.calls).not.toContain("pnpm lint");
    expect(r.output).toBe("");
    expect(check("test").output).toContain("tested=true");
  });

  it("refuses an unknown part", () => {
    const r = check("everything");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Unknown part 'everything'");
    expect(r.calls).toBe("");
  });
});
