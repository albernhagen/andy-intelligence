// The managed e2e check's own shell (AI-513): the shard step of platform/actions/e2e and the
// required `e2e` job of template/.github/workflows/e2e.yml (one job since AI-554), run as written
// with a fake pnpm.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel) => readFileSync(new globalThis.URL(rel, import.meta.url), "utf8");
const ACTION = read("./action.yml");
const TEMPLATE = read("../../../template/.github/workflows/e2e.yml");

/** The `run: |` block that follows `marker` in a YAML file, dedented. */
function runBlock(yaml, marker) {
  const lines = yaml.split("\n");
  const from = lines.findIndex((l) => l.includes(marker));
  const run = lines.findIndex((l, i) => i > from && /^\s*run: \|$/.test(l));
  const indent = lines[run].search(/\S/);
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    body.push(line);
  }
  const pad = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(pad)).join("\n");
}

/** Runs the Checks step in a temp dir with one Playwright folder and a fake pnpm. */
function checks({
  index,
  total,
  listFails = false,
  testFails = false,
  repeatEach = "1",
  workers = "",
  globalTimeout = "",
}) {
  const root = mkdtempSync(join(tmpdir(), "e2e-action-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "web"));
  const log = join(root, "calls");
  writeFileSync(
    join(bin, "pnpm"),
    [
      "#!/usr/bin/env bash",
      `echo "$*" >> "${log}"`,
      `if [[ "$*" == *"--list"* ]]; then exit ${listFails ? 1 : 0}; fi`,
      // A stress run's report, as Playwright writes it, when asked for one.
      `if [[ -n "$PLAYWRIGHT_JSON_OUTPUT_FILE" ]]; then echo '{"stats":{"duration":0},"suites":[]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"; fi`,
      `if [[ "$*" == "exec playwright test --ignore-snapshots"* ]]; then exit ${testFails ? 1 : 0}; fi`,
      "exit 0",
    ].join("\n"),
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  writeFileSync(join(root, "e2e-dirs"), "web\n");
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", runBlock(ACTION, "- name: Checks")], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      SHARD_INDEX: String(index),
      SHARD_TOTAL: String(total),
      REPEAT_EACH: String(repeatEach),
      WORKERS: workers,
      GLOBAL_TIMEOUT_MINUTES: globalTimeout,
      GITHUB_ACTION_PATH: new globalThis.URL(".", import.meta.url).pathname,
      GITHUB_STEP_SUMMARY: join(root, "summary"),
    },
  });
  let calls = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // no pnpm call
  }
  let summary = "";
  try {
    summary = readFileSync(join(root, "summary"), "utf8");
  } catch {
    // no summary written
  }
  return { status: r.status, out: r.stdout, calls, summary };
}

describe("e2e action: Checks step", () => {
  it("runs every test unsharded when shard-total is 1", () => {
    const r = checks({ index: 1, total: 1 });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "exec playwright install --with-deps",
      "exec playwright test --ignore-snapshots",
    ]);
  });

  it("lists the whole suite, then runs only its shard", () => {
    const r = checks({ index: 2, total: 4 });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "exec playwright install --with-deps",
      "exec playwright test --list",
      "exec playwright test --ignore-snapshots --shard=2/4 --pass-with-no-tests",
    ]);
  });

  it("fails a shard when the suite lists no tests", () => {
    const r = checks({ index: 1, total: 4, listFails: true });
    expect(r.status).toBe(1);
    expect(r.out).toContain("Playwright checks failed in web");
    expect(r.calls).not.toContain(
      "exec playwright test --ignore-snapshots --shard=1/4 --pass-with-no-tests",
    );
  });

  it("fails when a test fails", () => {
    expect(checks({ index: 3, total: 4, testFails: true }).status).toBe(1);
  });

  it("refuses a bad shard", () => {
    for (const [index, total] of [
      [0, 4],
      [5, 4],
      ["x", 4],
      [1, "0"],
    ]) {
      const r = checks({ index, total });
      expect(r.status).toBe(1);
      expect(r.out).toContain("bad shard");
      expect(r.calls).toEqual([]);
    }
  });
});

describe("e2e action: stress mode (AI-600)", () => {
  it("repeats every test with retries 0 and summarizes the run", () => {
    const r = checks({ index: 1, total: 1, repeatEach: 5, workers: "6", globalTimeout: "30" });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      "exec playwright install --with-deps",
      "exec playwright test --ignore-snapshots --repeat-each=5 --retries=0 --reporter=list,json,html --workers=6 --global-timeout=1800000",
    ]);
    expect(r.summary).toContain("### e2e stress in `web`");
    // The fake report runs no tests: an empty run gives no verdict.
    expect(r.summary).toContain("**Incomplete:** 0 test runs passed");
  });

  it("fails when a repeat fails, still writing the summary", () => {
    const r = checks({ index: 1, total: 1, repeatEach: 5, testFails: true });
    expect(r.status).toBe(1);
    expect(r.summary).toContain("### e2e stress in `web`");
  });

  it("writes no report or summary on a normal run", () => {
    const r = checks({ index: 1, total: 1 });
    expect(r.summary).toBe("");
  });

  it("refuses inputs past the caps", () => {
    for (const bad of [
      { repeatEach: 0 },
      { repeatEach: 21 },
      { repeatEach: "x" },
      { workers: "33" },
      { workers: "50%" },
      { globalTimeout: "0" },
    ]) {
      const r = checks({ index: 1, total: 1, ...bad });
      expect(r.status).toBe(1);
      expect(r.out).toContain("bad stress input");
      expect(r.calls).toEqual([]);
    }
  });
});

describe("e2e workflow template: the one required job", () => {
  it("is one job named e2e that runs the whole suite, unsharded (AI-554)", () => {
    const jobs = TEMPLATE.slice(TEMPLATE.indexOf("\njobs:\n"));
    expect(jobs.match(/^ {2}[\w-]+:$/gm)).toEqual(["  e2e:"]);
    expect(TEMPLATE).not.toContain("matrix:");
    expect(TEMPLATE).not.toContain("shard-total");
    expect(jobs).toContain("uses: ./platform/actions/e2e");
  });
});
