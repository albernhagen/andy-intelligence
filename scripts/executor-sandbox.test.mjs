import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkRunProblem,
  describeTampering,
  factsProblem,
  gitTampering,
  verifyCheck,
  verifyChecks,
  runnerActionsDir,
} from "./executor-sandbox.mjs";
import { testFilesIn } from "../packages/domain/src/main-fixed-checks.ts";
import { platformProblemOf } from "../packages/domain/src/platform-stops.ts";

// The task's reason as the executor's settle step writes it (ADR-0674 reads it).
const platformProblem = (problem) =>
  platformProblemOf(
    `The executor ran the project's checks after the agent and they did not pass (${problem}); nothing was pushed.`,
  ) !== null;
const COMMAND = "git update-index -q --refresh && env | cut -d= -f1 > .executor-sandbox-check";
const use = (name, input, id = "t1") => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const result = (isError = false, id = "t1") => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "" }] },
});
const done = { type: "result", subtype: "success" };

describe("sandbox check run", () => {
  it("GivenTheExactCommandRanOnceWithoutError_WhenChecked_ThenItPasses", () => {
    expect(checkRunProblem([use("Bash", { command: COMMAND }), result(), done], COMMAND)).toBe(
      null,
    );
  });

  it("GivenTheExactCommandWithATrailingNewline_WhenChecked_ThenItPasses", () => {
    const messages = [use("Bash", { command: `${COMMAND}\n` }), result()];
    expect(checkRunProblem(messages, `  ${COMMAND}`)).toBe(null);
  });

  it("GivenTheModelDroppedAClause_WhenChecked_ThenItFails", () => {
    const messages = [
      use("Bash", { command: "env | cut -d= -f1 > .executor-sandbox-check" }),
      result(),
    ];
    // AI-1355: the reason shows what ran, so the next failure names its own cause.
    expect(checkRunProblem(messages, COMMAND)).toBe(
      'the check ran a different command: "env | cut -d= -f1 > .executor-sandbox-check"',
    );
  });

  it("GivenALongDifferentCommand_WhenChecked_ThenTheReasonShowsItsStart (AI-1355)", () => {
    const messages = [use("Bash", { command: `echo ${"x".repeat(300)}` }), result()];
    const problem = checkRunProblem(messages, COMMAND);
    expect(problem).toBe(`the check ran a different command: "echo ${"x".repeat(114)}…"`);
  });

  it("GivenTheBashCallFailedInTheSandbox_WhenChecked_ThenItFails", () => {
    expect(checkRunProblem([use("Bash", { command: COMMAND }), result(true)], COMMAND)).toBe(
      "the Bash call failed in the sandbox",
    );
  });

  it("GivenTheModelWroteTheMarkerWithWrite_WhenChecked_ThenItFails", () => {
    const messages = [
      use("Write", { file_path: ".executor-sandbox-check", content: "abc" }),
      result(),
    ];
    expect(checkRunProblem(messages, COMMAND)).toBe("the check used Write, not only Bash");
  });

  it("GivenNoToolCallOrTwoBashCalls_WhenChecked_ThenItFails", () => {
    expect(checkRunProblem([done], COMMAND)).toMatch(/^the check made 0 Bash calls, not 1 \(/);
    const twice = [
      use("Bash", { command: COMMAND }),
      result(),
      use("Bash", { command: COMMAND }, "t2"),
      result(false, "t2"),
    ];
    expect(checkRunProblem(twice, COMMAND)).toBe("the check made 2 Bash calls, not 1");
  });

  it("GivenNoExecutionLog_WhenChecked_ThenItFails", () => {
    expect(checkRunProblem(null, COMMAND)).toMatch(/^no execution log \(the check step never ran/);
  });

  it("GivenTheSandboxReturnedAnError_WhenChecked_ThenTheReasonCarriesItsText", () => {
    const failed = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: true,
            content: [{ type: "text", text: "bwrap: Can't mkdir /x:\n Permission denied" }],
          },
        ],
      },
    };
    expect(checkRunProblem([use("Bash", { command: COMMAND }), failed], COMMAND)).toBe(
      "the Bash call failed in the sandbox: bwrap: Can't mkdir /x: Permission denied",
    );
  });
});

const HOST_PID1 = "/sbin/init splash ";
const facts = (over = {}) =>
  [
    `nonce=${over.nonce ?? "n0nce"}`,
    `pid1=${over.pid1 ?? "bwrap --new-session bash "}`,
    ...(over.env ?? ["PATH", "HOME", "TMPDIR"]).map((n) => `env=${n}`),
    "",
  ].join("\n");
const opts = { nonce: "n0nce", hostPid1: HOST_PID1 };

describe("failed checks reason (AI-1404)", () => {
  const failedWith = (text) => ({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          is_error: true,
          content: [{ type: "text", text }],
        },
      ],
    },
  });

  it("GivenLongChecksOutputEndingInAFailure_WhenChecked_ThenTheReasonKeepsItsStartAndTheFailingCheck", () => {
    const text = [
      "Exit code 1",
      "changed-checks: selected (17 changed files in 1 packages)",
      "=== PASS pnpm run lint:changed (16 files) (12s)",
      ...Array.from({ length: 80 }, (_, i) => `lint output line ${i}`),
      "=== FAIL pnpm --filter @andy/api test (40s)",
      "FAIL src/parity.test.ts > every route has an entry",
      "=== changed-checks: 2 run, 1 failed",
      "PASS pnpm run lint:changed (16 files)",
      "FAIL pnpm --filter @andy/api test",
    ].join("\n");
    const reason = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(reason).toMatch(
      /^the checks didn't all pass: failed test files: src\/parity\.test\.ts\. Output: Exit code 1 changed-checks: selected/,
    );
    expect(reason).toContain(" … ");
    expect(reason).toContain("FAIL src/parity.test.ts > every route has an entry");
    expect(reason).toMatch(/FAIL pnpm --filter @andy\/api test$/);
    expect(reason.length).toBeLessThanOrEqual(600);
  });

  const noise = Array.from({ length: 200 }, (_, i) => `AssertionError: expected ${i} to be 0`);
  it.each([
    [
      "the summary names them, the output's middle being cut",
      [
        ...noise,
        "=== changed-checks: 2 run, 1 failed",
        "FAIL pnpm exec vitest related --run --passWithNoTests (16 files)",
        "=== failed test files: infra/scripts/plan.test.ts, infra/scripts/apply.test.ts",
      ],
      ["infra/scripts/plan.test.ts", "infra/scripts/apply.test.ts"],
    ],
    [
      "the output alone marks them",
      [
        "=== FAIL pnpm run test (9s)",
        " ✓ |@andy/domain| src/ok.test.ts (3 tests)",
        " FAIL  |@andy/domain| src/plan.test.ts > writes",
        ...noise,
      ],
      ["src/plan.test.ts"],
    ],
  ])("GivenLongOutput_%s_WhenChecked_ThenTheControlPlaneReadsThem (AI-1529)", (_, lines, files) => {
    const text = ["Exit code 1", ...lines].join("\n");
    const problem = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(problem.length).toBeLessThanOrEqual(600);
    expect(testFilesIn([problem])).toEqual(files);
  });

  it("GivenTheSummaryLineHoldsOtherText_WhenChecked_ThenOnlyTestFilesLeadTheReason (AI-1529)", () => {
    const text =
      "x\n=== changed-checks: 1 run, 1 failed\n=== failed test files: Andy must approve, a.test.ts";
    const problem = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(problem).toBe(
      "the checks didn't all pass: failed test files: a.test.ts. Output: x === changed-checks: 1 run, 1 failed",
    );
  });

  it("GivenTheTwoCopiesOfTheReader_WhenCompared_ThenTheyAreAlike (AI-1529)", () => {
    const block = (name) =>
      /\/\/ ---- failed test files[^]*\/\/ ---- end of failed test files ----/.exec(
        readFileSync(join(import.meta.dirname, name), "utf8"),
      )?.[0];
    expect(block("changed-checks.mjs")).toBeTruthy();
    expect(block("changed-checks.mjs")).toBe(block("executor-failed-files.mjs"));
  });

  it("GivenManyFailedFiles_WhenChecked_ThenTheReasonStaysWithinTheWorkflowsCut (AI-1529)", () => {
    const many = Array.from(
      { length: 20 },
      (_, i) => `packages/domain/src/a-long-name-${i}.test.ts`,
    );
    const text = [
      ...noise,
      "=== changed-checks: 1 run, 1 failed",
      `=== failed test files: ${many.join(", ")}`,
    ].join("\n");
    const problem = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(problem.length).toBeLessThanOrEqual(600);
    expect(testFilesIn([problem]).length).toBeGreaterThan(5);
    expect(problem).toContain("=== changed-checks: 1 run, 1 failed");
  });

  it("GivenTheChecksRanAndAFileWasUnreadable_WhenChecked_ThenItStaysAPlatformStop (AI-1406)", () => {
    const text = [
      "Exit code 1",
      "=== FAIL pnpm run --if-present lint (7s)",
      "[error] EACCES: permission denied, open 'CODEOWNERS'",
    ].join("\n");
    const reason = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(reason).toMatch(/^the Bash call failed in the sandbox: /);
    expect(platformProblem(reason)).toBe(true);
  });

  it("GivenAFailingTestThatMentionsPermissionDenied_WhenChecked_ThenItIsThePrs (AI-1406)", () => {
    const text = [
      "Exit code 1",
      "=== FAIL pnpm run test (9s)",
      "AssertionError: expected 'permission denied for project p1' to be 'ok'",
      "expected error code EACCES",
      "=== changed-checks: 1 run, 1 failed",
    ].join("\n");
    const reason = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(reason).toMatch(/^the checks didn't all pass: /);
    expect(platformProblem(reason)).toBe(false);
  });

  it("GivenTheChecksRanAndFailed_WhenChecked_ThenItIsThePrsNotAPlatformStop (AI-1406)", () => {
    const text = "Exit code 1\n=== FAIL pnpm run test (9s)\n=== changed-checks: 1 run, 1 failed";
    const reason = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(reason).toBe(`the checks didn't all pass: ${text.replace(/\s+/g, " ")}`);
    expect(platformProblem(reason)).toBe(false);
  });

  // AI-1418: prettier's real output for a root CODEOWNERS the sandbox blocks (MEDI-342, PR 596).
  const PRETTIER = [
    "Exit code 1",
    "changed-checks: selected (21 changed files in 1 packages)",
    "=== FAIL pnpm run --if-present lint (7s)",
    '[error] Unable to read file "CODEOWNERS":',
    "[error] EACCES: permission denied, open '/home/runner/work/medi/medi/CODEOWNERS'",
    "All matched files use Prettier code style!",
    "=== PASS pnpm run --if-present test (40s)",
    "=== changed-checks: 2 run, 1 failed",
    "FAIL pnpm run --if-present lint",
    "PASS pnpm run --if-present test",
  ];
  const run = (lines) =>
    checkRunProblem([use("Bash", { command: COMMAND }), failedWith(lines.join("\n"))], COMMAND);

  it("GivenEveryFailedStepHasABlockedRead_WhenChecked_ThenItIsAPlatformStop (AI-1418)", () => {
    const reason = run([
      ...PRETTIER,
      "=== sandbox blocked: pnpm run --if-present lint (CODEOWNERS)",
    ]);
    expect(reason).toMatch(/^the sandbox blocked a file the checks read \(CODEOWNERS\): /);
    expect(platformProblem(reason)).toBe(true);
  });

  it("GivenAnotherStepFailedForReal_WhenChecked_ThenItIsThePrs (AI-1418)", () => {
    const lines = PRETTIER.filter((l) => !l.includes("EACCES")).map((l) =>
      l.replace("PASS pnpm run --if-present test", "FAIL pnpm run --if-present test"),
    );
    const reason = run([
      ...lines.map((l) => l.replace("2 run, 1 failed", "2 run, 2 failed")),
      "=== sandbox blocked: pnpm run --if-present lint (CODEOWNERS)",
    ]);
    expect(reason).toMatch(/^the checks didn't all pass: /);
    expect(platformProblem(reason)).toBe(false);
  });

  it("GivenAColouredEaccesLine_WhenChecked_ThenItStaysAPlatformStop (AI-1418)", () => {
    const esc = String.fromCharCode(27);
    const reason = run(PRETTIER.map((l) => l.replace("[error]", `${esc}[31m[error]${esc}[39m`)));
    expect(platformProblem(reason)).toBe(true);
  });

  it("GivenShortOutput_WhenChecked_ThenTheReasonShowsItWhole", () => {
    const text = "x".repeat(400);
    const reason = checkRunProblem([use("Bash", { command: COMMAND }), failedWith(text)], COMMAND);
    expect(reason).toBe(`the Bash call failed in the sandbox: ${text}`);
  });
});

describe("sandbox check facts", () => {
  it("GivenTheNonceItsOwnPid1AndNoCredentials_WhenChecked_ThenItPasses", () => {
    expect(factsProblem(facts(), opts)).toBe(null);
  });

  it("GivenACredentialVariableReachedTheSandbox_WhenChecked_ThenItFailsNamingIt", () => {
    const text = facts({ env: ["PATH", "GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] });
    expect(factsProblem(text, opts)).toBe(
      "credential variables reached the sandbox: CLAUDE_CODE_OAUTH_TOKEN, GITHUB_TOKEN",
    );
  });

  it("GivenTheRunnersOwnPid1_WhenChecked_ThenItFails", () => {
    expect(factsProblem(facts({ pid1: HOST_PID1 }), opts)).toMatch(/runner's own/);
  });

  it("GivenAWrongNonceNoFileOrNoEnvNames_WhenChecked_ThenItFails", () => {
    expect(factsProblem(facts({ nonce: "guess" }), opts)).toBe("the nonce is missing or wrong");
    expect(factsProblem(null, opts)).toBe("the command wrote no facts file");
    expect(factsProblem(facts({ env: [] }), opts)).toBe("no environment names");
  });

  it("GivenAPassingRun_WhenTheFactsFileIsGoodOrMissing_ThenTheResultFollowsAndTheMarkerIsGone", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-"));
    const marker = join(dir, ".executor-sandbox-check");
    const messages = [use("Bash", { command: COMMAND }), result()];
    const args = { messages, command: COMMAND, marker, ...opts };
    writeFileSync(marker, facts());
    expect(verifyCheck(args)).toBe(null);
    expect(existsSync(marker)).toBe(false);
    expect(verifyCheck(args)).toBe("the command wrote no facts file");
  });
});

describe("sync checks run (AI-72)", () => {
  const CHECKS = "pnpm run --if-present test && printf 'nonce=%s' \"$N\" > /tmp/agent/m";
  const marker = () => join(mkdtempSync(join(tmpdir(), "checks-")), "sync-checks-passed");

  it("GivenTheChecksRanAndWroteTheNonce_WhenVerified_ThenTheyPassAndTheMarkerIsGone", () => {
    const m = marker();
    writeFileSync(m, "nonce=abc\n");
    const messages = [use("Bash", { command: CHECKS }), result()];
    expect(verifyChecks({ messages, command: CHECKS, marker: m, nonce: "abc" })).toBe(null);
    expect(existsSync(m)).toBe(false);
  });

  it("GivenAFailedCheckNoMarkerOrAStaleNonce_WhenVerified_ThenTheyFail", () => {
    const ok = [use("Bash", { command: CHECKS }), result()];
    expect(verifyChecks({ messages: ok, command: CHECKS, marker: marker(), nonce: "abc" })).toMatch(
      /didn't all pass/,
    );
    const stale = marker();
    writeFileSync(stale, "nonce=old\n");
    expect(verifyChecks({ messages: ok, command: CHECKS, marker: stale, nonce: "abc" })).toMatch(
      /didn't all pass/,
    );
    const failed = [use("Bash", { command: CHECKS }), result(true)];
    const written = marker();
    writeFileSync(written, "nonce=abc\n");
    expect(verifyChecks({ messages: failed, command: CHECKS, marker: written, nonce: "abc" })).toBe(
      "the Bash call failed in the sandbox",
    );
    const other = [use("Bash", { command: "true" }), result()];
    expect(verifyChecks({ messages: other, command: CHECKS, marker: written, nonce: "abc" })).toBe(
      'the check ran a different command: "true"',
    );
  });
});

describe("sandbox check marker", () => {
  it("GivenTheMarkerIsASymlinkToGoodFacts_WhenVerified_ThenItIsNotFollowed", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-"));
    const target = join(dir, "elsewhere");
    writeFileSync(target, facts());
    const marker = join(dir, ".executor-sandbox-check");
    symlinkSync(target, marker);
    const messages = [use("Bash", { command: COMMAND }), result()];
    expect(verifyCheck({ messages, command: COMMAND, marker, ...opts })).toBe(
      "the command wrote no facts file",
    );
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(target)).toBe(true);
  });
});

describe("git tampering", () => {
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "git-"));
    for (const side of ["pristine", "live"]) {
      mkdirSync(join(root, side, "hooks"), { recursive: true });
      mkdirSync(join(root, side, "info"), { recursive: true });
      mkdirSync(join(root, side, "objects", "info"), { recursive: true });
      writeFileSync(join(root, side, "config"), "[core]\n");
      writeFileSync(join(root, side, "info", "exclude"), "");
      writeFileSync(join(root, side, "index"), side);
    }
    return { pristine: join(root, "pristine"), live: join(root, "live"), root };
  };

  it("GivenOnlyTheIndexAndRefsChanged_WhenChecked_ThenNothingIsReported", () => {
    const r = repo();
    mkdirSync(join(r.live, "refs", "heads"), { recursive: true });
    writeFileSync(join(r.live, "refs", "heads", "x"), "0000\n");
    expect(gitTampering(r)).toEqual([]);
  });

  it("GivenAPlantedCommondirAttributesAndAlternates_WhenChecked_ThenEachIsReported", () => {
    const r = repo();
    writeFileSync(join(r.live, "commondir"), "/tmp/agent/evil\n");
    writeFileSync(join(r.live, "info", "attributes"), "* filter=x\n");
    writeFileSync(join(r.live, "objects", "info", "alternates"), "/tmp/agent/objects\n");
    expect(gitTampering(r)).toEqual(["commondir", "info", "objects/info/alternates"]);
  });

  it("GivenConfigReplacedBySymlinkOrAHookAdded_WhenChecked_ThenBothAreReported", () => {
    const r = repo();
    writeFileSync(join(r.root, "evil"), "[core]\n");
    const cfg = join(r.live, "config");
    rmSync(cfg);
    symlinkSync(join(r.root, "evil"), cfg);
    writeFileSync(join(r.live, "hooks", "post-checkout"), "#!/bin/sh\n");
    expect(gitTampering(r)).toEqual(["config", "hooks"]);
  });

  it("GivenClaudeCodesEmptyPinDirsAndAnEmptyAlternatesPlaceholder_WhenChecked_ThenNothingIsReported", () => {
    // Claude Code 2.1.329's sandbox (AI-437, run 46574823604).
    const r = repo();
    mkdirSync(join(r.live, "info", ".claude-sandbox-noreplace"));
    mkdirSync(join(r.live, "objects", "info", ".claude-sandbox-noreplace"));
    writeFileSync(join(r.live, "objects", "info", "alternates"), "");
    expect(gitTampering(r)).toEqual([]);
  });

  it("GivenAPinDirWithContentsOrAPinSymlink_WhenChecked_ThenItsDirectoryIsReported", () => {
    const r = repo();
    mkdirSync(join(r.live, "info", ".claude-sandbox-noreplace"));
    writeFileSync(join(r.live, "info", ".claude-sandbox-noreplace", "x"), "y");
    symlinkSync("/tmp", join(r.live, "hooks", ".claude-sandbox-noreplace"));
    expect(describeTampering(r)).toEqual([
      "hooks (.claude-sandbox-noreplace)",
      "info (.claude-sandbox-noreplace)",
    ]);
  });

  it("GivenANonEmptyOrSymlinkedPlaceholderOrAnEmptiedFile_WhenChecked_ThenItIsReported", () => {
    const r = repo();
    writeFileSync(join(r.pristine, "commondir"), ".\n");
    writeFileSync(join(r.live, "commondir"), "");
    writeFileSync(join(r.live, "objects", "info", "alternates"), "/tmp/agent/objects\n");
    expect(gitTampering(r)).toEqual(["commondir", "objects/info/alternates"]);
    const s = repo();
    symlinkSync("/dev/null", join(s.live, "objects", "info", "alternates"));
    expect(gitTampering(s)).toEqual(["objects/info/alternates"]);
  });

  it("GivenGitReplacedByASymlink_WhenChecked_ThenGitItselfIsReported", () => {
    const r = repo();
    const live = join(r.root, "link");
    symlinkSync(r.pristine, live);
    expect(gitTampering({ pristine: r.pristine, live })).toEqual([".git"]);
  });
});

describe("git tampering with claude-code-action's own writes", () => {
  // The writes the pinned action makes outside the sandbox before Claude starts (AI-47):
  // src/github/operations/git-config.ts and restore-config.ts at d70510b.
  // Built at runtime: a credential-shaped URL literal trips the secret scan (trufflehog).
  const tokenUrl = (host, path) =>
    ["https://x-access-token:", "fake-token", "@", host, path].join("");
  const actionWrites = (git) => {
    git("config", "user.name", "claude[bot]");
    git("config", "user.email", "41898282+claude[bot]@users.noreply.github.com");
    git("remote", "set-url", "origin", tokenUrl("github.com", "/o/r.git"));
    appendFileSync(join(git.dir, "info", "exclude"), "/.claude-pr/\n");
  };
  // Hermetic: a git hook (pre-push) runs tests with GIT_DIR set, which would aim these commands
  // at the real repository.
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const checkout = () => {
    const root = mkdtempSync(join(tmpdir(), "gitreal-"));
    const work = join(root, "work");
    execFileSync("git", ["init", "-q", work], { env: gitEnv });
    const git = (...args) =>
      execFileSync("git", ["-C", work, ...args], { encoding: "utf8", env: gitEnv });
    git.dir = join(work, ".git");
    git("remote", "add", "origin", "https://github.com/o/r");
    cpSync(git.dir, join(root, "pristine.git"), { recursive: true });
    return { git, pristine: join(root, "pristine.git"), live: git.dir };
  };

  it("GivenOnlyTheActionsUserRemoteAndExcludeWrites_WhenChecked_ThenNothingIsReported", () => {
    const c = checkout();
    actionWrites(c.git);
    expect(gitTampering(c)).toEqual([]);
  });

  // The action's form when `allowed_bots` is set (v1.0.284, AI-437): a helper, no token in the URL.
  const helper =
    "!'/home/runner/work/_actions/anthropics/claude-code-action/c84e279f859e2591391e95bd309286eb111c345f/.git-credential-gh-token'";
  const helperWrites = (git) => {
    git("config", "user.name", "claude[bot]");
    git("config", "user.email", "41898282+claude[bot]@users.noreply.github.com");
    git("remote", "set-url", "origin", "https://x-access-token@github.com/o/r.git");
    git("config", "credential.https://github.com.helper", helper);
    appendFileSync(join(git.dir, "info", "exclude"), "/.claude-pr/\n");
  };

  const actionsDir = runnerActionsDir({ RUNNER_WORKSPACE: "/home/runner/work/r" });

  it("GivenTheActionsCredentialHelperForm_WhenChecked_ThenNothingIsReported", () => {
    const c = checkout();
    helperWrites(c.git);
    expect(gitTampering({ ...c, actionsDir })).toEqual([]);
  });

  it("GivenTheActionsHelperFormButNoRunnerActionsDir_WhenChecked_ThenConfigIsReported", () => {
    const c = checkout();
    helperWrites(c.git);
    expect(gitTampering(c)).toEqual(["config"]);
    expect(runnerActionsDir({})).toBeNull();
  });

  it("GivenAHelperThatIsNotTheActionsOwn_WhenChecked_ThenConfigIsReported", () => {
    for (const [key, value] of [
      ["credential.https://github.com.helper", "!/tmp/agent/steal"],
      ["credential.https://github.com.helper", "!'/tmp/agent/.git-credential-gh-token'"],
      // The action's directory shape somewhere the agent can write.
      [
        "credential.https://github.com.helper",
        helper.replace("/home/runner/work/_actions", "/tmp/agent/_actions"),
      ],
      [
        "credential.https://github.com.helper",
        helper.replace("/home/runner/work/_actions", "/home/runner/work/_actions/../x/_actions"),
      ],
      ["credential.https://evil.example.helper", helper],
      ["credential.helper", helper],
    ]) {
      const c = checkout();
      helperWrites(c.git);
      c.git("config", "--add", key, value);
      expect(gitTampering({ ...c, actionsDir })).toEqual(["config"]);
    }
  });

  it("GivenACredentialHelperOrFsmonitorBesideTheActionsWrites_WhenChecked_ThenConfigIsReported", () => {
    for (const [key, value] of [
      ["credential.helper", "/tmp/agent/steal"],
      ["core.fsmonitor", "/tmp/agent/run"],
      ["core.sshCommand", "/tmp/agent/run"],
    ]) {
      const c = checkout();
      actionWrites(c.git);
      c.git("config", key, value);
      expect(gitTampering(c)).toEqual(["config"]);
    }
  });

  it("GivenARemoteUrlThatIsNotTheActionsFormOfTheSameUrl_WhenChecked_ThenConfigIsReported", () => {
    for (const url of [
      "ext::sh -c /tmp/agent/run",
      tokenUrl("evil.example", "/o/r.git"),
      "https://github.com/other/r.git",
    ]) {
      const c = checkout();
      actionWrites(c.git);
      c.git("remote", "set-url", "origin", url);
      expect(gitTampering(c)).toEqual(["config"]);
    }
  });

  it("GivenAnyChangeToTheExcludeFile_WhenChecked_ThenNothingIsReported", () => {
    const c = checkout();
    actionWrites(c.git);
    appendFileSync(join(c.live, "info", "exclude"), "src/\n");
    expect(gitTampering(c)).toEqual([]);
    const d = checkout();
    rmSync(join(d.live, "info", "exclude"));
    expect(gitTampering(d)).toEqual([]);
  });

  it("GivenTheExcludeFileReplacedBySymlink_WhenChecked_ThenInfoIsReported", () => {
    const c = checkout();
    rmSync(join(c.live, "info", "exclude"));
    symlinkSync("/dev/zero", join(c.live, "info", "exclude"));
    expect(describeTampering(c)).toEqual(["info (exclude)"]);
  });

  it("GivenAnAttributesFileBesideTheActionsWrites_WhenChecked_ThenInfoIsReportedNamingIt", () => {
    const c = checkout();
    actionWrites(c.git);
    writeFileSync(join(c.live, "info", "attributes"), "* filter=x\n");
    expect(gitTampering(c)).toEqual(["info"]);
    expect(describeTampering(c)).toEqual(["info (attributes)"]);
  });

  it("GivenAChangedFileAndAChangedDirectory_WhenDescribed_ThenTheFileAndTheChangedEntriesAreNamed", () => {
    const c = checkout();
    writeFileSync(join(c.live, "commondir"), "/tmp/agent/evil\n");
    writeFileSync(join(c.live, "hooks", "post-checkout"), "#!/bin/sh\n");
    expect(describeTampering(c)).toEqual(["commondir", "hooks (post-checkout)"]);
  });
});

describe("sandbox check run: no Bash call", () => {
  it("GivenTheModelRepliedWithoutCallingBash_WhenChecked_ThenTheReasonQuotesTheReplyAndSaysItIsThePlatform", () => {
    const reply = {
      type: "assistant",
      message: { content: [{ type: "text", text: "I can't run that command." }] },
    };
    const problem = checkRunProblem([reply, done], COMMAND);
    expect(problem).toContain("the check made 0 Bash calls, not 1");
    expect(problem).toContain('the model replied: "I can\'t run that command."');
    expect(problem).toContain("not caused by the ticket");
  });

  it("GivenTheRunEndedWithAnErrorAndNoReply_WhenChecked_ThenTheReasonNamesTheSubtype", () => {
    const ended = { type: "result", subtype: "error_max_turns", is_error: true };
    expect(checkRunProblem([ended], COMMAND)).toContain("the run ended with error_max_turns");
  });

  it("GivenAReplyAndAnErroredRun_WhenChecked_ThenTheReasonNamesBoth", () => {
    const reply = {
      type: "assistant",
      message: { content: [{ type: "text", text: "Running it now." }] },
    };
    const ended = { type: "result", subtype: "error_max_turns", is_error: true };
    expect(checkRunProblem([reply, ended], COMMAND)).toContain(
      'the run ended with error_max_turns after the model replied: "Running it now."',
    );
  });
});
