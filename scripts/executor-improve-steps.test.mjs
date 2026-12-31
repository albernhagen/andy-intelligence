import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKFLOW, runContext, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";

/**
 * The executor workflow's parts for AI-1189 (Improve publishes its fixes), AI-1201 (the report
 * sends the starting commit), AI-451 (a sync or fix reads CODEOWNERS from the default branch) and
 * AI-1171 (a build PR opens as draft on a project with previews).
 */

for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}

const block = (name) => stepBlock(name).join("\n");

describe("the Improve task on the executor (AI-1189)", () => {
  it("GivenAnImproveTask_WhenTheContextIsRead_ThenItIsNotReadOnly", () => {
    const r = runContext({
      runId: "run1",
      step: "improve",
      model: "opus",
      maxTurns: 40,
      prompt: "p",
      ticket: null,
      sync: null,
    });
    expect(r.status, r.log).toBe(0);
    expect(r.value("read_only")).toBe("false");
  });

  it("GivenAnImproveTask_WhenTheModeIsDecided_ThenItEdits", () => {
    const script = stepScript("Decide the agent's mode");
    const out = join(mkdtempSync(join(tmpdir(), "mode-")), "out");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: { ...process.env, STEP: "improve", GITHUB_OUTPUT: out },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toContain("edits=true");
  });

  it("GivenTheWorkflow_WhenRead_ThenImprovePublishesThroughThePublishJobAndReportsItsPrs", () => {
    const step = block("Publish the fixes (improve)");
    expect(step).toContain("if: needs.context.outputs.step == 'improve'");
    expect(step).toContain('executor-publish.mjs" improve');
    expect(WORKFLOW).toContain(
      "(needs.context.outputs.step == 'improve' && needs.agent.outputs.has_change == 'true')",
    );
    expect(WORKFLOW).toContain("improve_pull_requests: ${{ steps.improve.outputs.pull_requests }}");
    const report = block("Report to the control plane");
    expect(report).toContain(
      "IMPROVE_PULL_REQUESTS: ${{ needs.publish.outputs.improve_pull_requests }}",
    );
    expect(report).toContain("improvePullRequests:");
  });
});

describe("the starting commit (AI-1201)", () => {
  it("GivenACheckout_WhenTheStepRuns_ThenItOutputsHeadsSha", () => {
    const repo = mkdtempSync(join(tmpdir(), "start-"));
    const git = (...a) =>
      execFileSync("git", a, {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@e",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@e",
        },
      }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    const out = join(repo, "..", `${repo.split("/").pop()}.out`);
    writeFileSync(out, "");
    const r = spawnSync(
      "bash",
      ["-eo", "pipefail", "-c", stepScript("Record the starting commit (build, refine)")],
      {
        cwd: repo,
        env: { ...process.env, GITHUB_OUTPUT: out },
        encoding: "utf8",
      },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(`sha=${git("rev-parse", "HEAD")}\n`);
    expect(block("Record the starting commit (build, refine)")).toContain(
      "if: needs.context.outputs.step == 'build' || needs.context.outputs.step == 'refine'",
    );
  });

  it("GivenAStartingCommit_WhenTheReportIsBuilt_ThenItCarriesStartShaOnlyWhenItIs40Hex", () => {
    const step = block("Build the run report");
    expect(step).toContain("START_SHA: ${{ steps.start.outputs.sha }}");
    const script = stepScript("Build the run report");
    const fragment = script.slice(script.indexOf("# AI-1201"), script.indexOf('echo "status:'));
    const run = (sha) =>
      spawnSync(
        "bash",
        ["-eo", "pipefail", "-c", `report='{"status":"succeeded"}'\n${fragment}\necho "$report"`],
        { env: { ...process.env, START_SHA: sha }, encoding: "utf8" },
      ).stdout.trim();
    const sha = "a".repeat(40);
    expect(JSON.parse(run(sha))).toEqual({ status: "succeeded", startSha: sha });
    expect(JSON.parse(run("HEAD; rm -rf /"))).toEqual({ status: "succeeded" });
    expect(JSON.parse(run(""))).toEqual({ status: "succeeded" });
  });
});

describe("kept paths for sync and fix publishes (AI-451)", () => {
  it("GivenASyncOrFix_WhenItPublishes_ThenCodeownersComesFromTheDefaultBranchCheckout", () => {
    const checkout = block("Check out the default branch's CODEOWNERS (sync, fix)");
    expect(checkout).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(checkout).toContain("path: .executor-base");
    expect(checkout).toContain("persist-credentials: false");
    for (const name of ["Publish the merge (sync)", "Publish the fix (fix)"]) {
      const script = stepScript(name);
      expect(script, name).toContain('mv .executor-base "$RUNNER_TEMP/base"');
      expect(script, name).toContain('if [ -f "$RUNNER_TEMP/base/$f" ]');
      expect(script, name).not.toMatch(/if \[ -f "\$f" \]/);
    }
  });
});

describe("the files a fix's PR changes (AI-1471)", () => {
  /** Runs the profile step's own lines that list them, in a clone where main moved on. */
  function prFiles(step, defaultBranch = "main") {
    const script = stepScript("Install the permission profile as managed settings");
    const from = script.indexOf('pr_files="$RUNNER_TEMP/pr-files"');
    const part = script.slice(from, script.indexOf("node ", from));
    const dir = mkdtempSync(join(tmpdir(), "pr-files-"));
    const setup = [
      "git init -q -b main . && git config user.name t && git config user.email t@example.com",
      "echo a > a && git add -A && git commit -qm base && git checkout -qb pr",
      "mkdir -p platform/actions/x && echo b > platform/actions/x/action.yml",
      "git add -A && git commit -qm pr && git checkout -q main",
      "echo c > AGENTS.md && git add -A && git commit -qm moved",
      "git update-ref refs/remotes/origin/main main && git checkout -q pr",
    ].join("\n");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const run = spawnSync("bash", ["-eo", "pipefail", "-c", `${setup}\n${part}`], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, RUNNER_TEMP: dir, STEP: step, DEFAULT_BRANCH: defaultBranch },
    });
    expect(run.status, run.stderr).toBe(0);
    return readFileSync(join(dir, "pr-files"), "utf8").split("\0").filter(Boolean);
  }

  it("GivenAFix_WhenTheProfileIsBuilt_ThenItGetsOnlyTheFilesThePrChanged", () => {
    expect(prFiles("fix")).toEqual(["platform/actions/x/action.yml"]);
  });

  it("GivenAnotherStepOrNoSharedHistory_WhenTheProfileIsBuilt_ThenTheListIsEmpty", () => {
    expect(prFiles("sync")).toEqual([]);
    expect(prFiles("fix", "gone")).toEqual([]);
  });

  it("GivenTheFixPublish_WhenRead_ThenItComparesWithTheDefaultBranchItself", () => {
    expect(block("Publish the fix (fix)")).toContain(
      "DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}",
    );
    expect(
      block("Check out the agent's base commit (the PR head with history for sync and fix)"),
    ).toContain("needs.context.outputs.step == 'fix') && '0' || '1')");
  });
});

describe("build PRs open as draft on a project with previews (AI-1171)", () => {
  it("GivenTheBuildPublishStep_WhenRead_ThenPreviewsFollowsThePreviewAndCheckVariables", () => {
    const b = block("Publish the change");
    expect(b).toContain(
      "PREVIEWS: ${{ (vars.GCP_PREVIEW_SERVICE != '' && vars.GCP_PREVIEW_CHECK_SA != '') || (vars.GCP_DEV_PREVIEW_SERVICE != '' && vars.GCP_DEV_PREVIEW_CHECK_SA != '') }}",
    );
    // Only the build's publish opens a PR with a preview check after it.
    expect(WORKFLOW.match(/^\s+PREVIEWS:/gm)).toHaveLength(1);
  });

  it("GivenTheTemplatePreviewWorkflow_WhenRead_ThenItsPathsIgnoreIsWhatThePublishSkips", async () => {
    const { PREVIEW_IGNORED_GLOBS } = await import("./executor-publish-paths.mjs");
    const preview = readFileSync("template/.github/workflows/preview.yml", "utf8");
    const ignore = /paths-ignore:\n((?:\s+- .+\n)+)/.exec(preview)?.[1] ?? "";
    const listed = [...ignore.matchAll(/- "([^"]+)"/g)].map((m) => m[1]);
    // GitHub's `**.md` is any Markdown file at any depth: `**/*.md` here.
    expect(listed.map((g) => (g === "**.md" ? "**/*.md" : g))).toEqual(PREVIEW_IGNORED_GLOBS);
    // And the preview job's own gate names the same variables as the publish step.
    expect(preview).toContain(
      "vars.GCP_PREVIEW_SERVICE != '' || vars.GCP_DEV_PREVIEW_SERVICE != ''",
    );
    expect(preview).toContain(
      "vars.GCP_PREVIEW_CHECK_SA != '' || vars.GCP_DEV_PREVIEW_CHECK_SA != ''",
    );
  });
});
