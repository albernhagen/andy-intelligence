// The required `check` gate's own shell (AI-554): platform/actions/ci-check/check.sh, run as written
// with a fake pnpm and node, so a failed piece can never pass.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new globalThis.URL("./check.sh", import.meta.url));

/**
 * Runs check.sh with PART; `fail` names the pnpm scripts that exit 1. `tools` adds a fake actionlint
 * and terraform script (`fail` may name them too); without it both are skipped, as in a repo with no
 * workflows and no infra/.
 */
function check(part, fail = [], tools = false) {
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
  const tool = (name) =>
    `echo "${name} $*" >> "${dir}/calls"; ${fail.includes(name) ? `echo "${name} broke"; exit 1` : "exit 0"}`;
  fake("actionlint", tool("actionlint"));
  writeFileSync(join(dir, "terraform.sh"), tool("terraform"));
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
      ACTIONLINT: tools ? join(bin, "actionlint") : "",
      TERRAFORM: tools ? join(dir, "terraform.sh") : "",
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
    expect(r.stdout).toContain("check: lint typecheck test build actionlint terraform passed.");
    expect(r.stdout).toContain("actionlint: no .github/workflows; skipped");
    expect(r.stdout).toContain("terraform: no infra/ folder; skipped");
  });

  it("runs actionlint and terraform beside the rest, and fails when either fails", () => {
    const ok = check("all", [], true);
    expect(ok.status).toBe(0);
    expect(ok.calls).toContain("actionlint -color");
    expect(ok.calls).toContain("terraform");
    for (const piece of ["actionlint", "terraform"]) {
      const r = check("all", [piece], true);
      expect(r.status, piece).toBe(1);
      expect(r.stdout).toContain(`::error title=check::${piece} failed`);
      expect(r.stdout).toContain(`${piece} broke`);
      expect(r.stdout).toMatch(/::group::lint \(passed/);
    }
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
    for (const piece of ["lint", "typecheck", "test", "build", "actionlint", "terraform"]) {
      const r = check(piece, [piece], true);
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
