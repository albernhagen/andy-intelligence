// The action's own shell (AI-1466): it only ever turns auto-merge off, and only where the old
// workflow turned it on. Run as written, with a fake gh that applies the real --jq filter.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new globalThis.URL("../../..", import.meta.url));
const ACTION = readFileSync(
  join(ROOT, "platform/actions/dependabot-auto-merge/action.yml"),
  "utf8",
);
const SCRIPT = ACTION.slice(ACTION.indexOf("run: |\n") + 7).replace(/^ {8}/gm, "");

function run(prs, { fails = 0, status = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dependabot-off-"));
  const log = join(dir, "merges");
  writeFileSync(log, "");
  writeFileSync(join(dir, "prs.json"), JSON.stringify(prs));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
if [ "$1" = api ]; then jq -r "\${@: -1}" "${dir}/prs.json"; else echo "$*" >> "${log}"; [ "$3" != ${fails} ]; fi
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_REPO: "o/r" },
  });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(status);
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}

const pr = (number, author, enabledBy) => ({
  number,
  user: { login: author },
  auto_merge: enabledBy ? { enabled_by: { login: enabledBy } } : null,
});

describe("dependabot-auto-merge action (AI-1466)", () => {
  it("GivenOpenPrs_WhenItRuns_ThenOnlyDependabotPrsTheWorkflowTurnedOnAreTurnedOff", () => {
    expect(
      run([
        pr(1, "dependabot[bot]", "github-actions[bot]"),
        pr(2, "dependabot[bot]", null),
        pr(3, "dependabot[bot]", "albernhagen"),
        pr(4, "albernhagen", "github-actions[bot]"),
        pr(5, "dependabot[bot]", "github-actions[bot]"),
      ]),
    ).toEqual(["pr merge 1 --disable-auto", "pr merge 5 --disable-auto"]);
  });

  it("GivenNoneTurnedOn_WhenItRuns_ThenNothingChanges", () => {
    expect(run([pr(2, "dependabot[bot]", null)])).toEqual([]);
  });

  it("GivenOnePrFails_WhenItRuns_ThenTheRestAreStillTurnedOffAndTheJobFails", () => {
    const prs = [1, 2].map((n) => pr(n, "dependabot[bot]", "github-actions[bot]"));
    expect(run(prs, { fails: 1, status: 1 })).toHaveLength(2);
  });

  it("GivenEveryWorkflowActionAndScript_WhenRead_ThenNoneMergesAPr", () => {
    // The merge queue is the platform's one way to merge: it reads the project's merge mode.
    const files = [
      ".github/workflows",
      "template/.github/workflows",
      "platform",
      "scripts",
    ].flatMap((d) =>
      readdirSync(join(ROOT, d), { recursive: true })
        .filter((f) => /\.(ya?ml|mjs|sh)$/.test(f) && !/\.test\.mjs$/.test(f))
        .map((f) => join(d, f)),
    );
    expect(files.length).toBeGreaterThan(30);
    const merges = files.filter((f) =>
      readFileSync(join(ROOT, f), "utf8")
        .split("\n")
        .some(
          (l) =>
            !/^\s*(#|\/\/|\*)/.test(l) &&
            !l.includes("--disable-auto") &&
            /\bgh pr merge\b|pulls\/[^"'\s]*\/merge\b|"merge",\s*$|enablePullRequestAutoMerge/.test(
              l,
            ),
        ),
    );
    // Setup's own step: it merges the first PR only after the person running it says yes.
    expect(merges).toEqual(["platform/baseline/onboard.mjs"]);
  });
});
