import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScript, ROOT } from "./agent-review-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";
import { evaluate } from "./review-gate.mjs";

// Runs the "Gate and comment" step of platform/actions/agent-review-finish as written, under the
// runner's `bash -eo pipefail`, with a fake `gh` serving this role's sticky comment (ADR-0140).
const ACTION_DIR = join(ROOT, "platform/actions/agent-review-finish");

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
args="$*"
if [[ "$args" == *"-X PUT"* ]]; then
  echo "$args" > "$FAKE/put-args"
  [ -n "\${FAKE_PUT_FAIL:-}" ] && { echo "HTTP 503: Artifact storage is temporarily unavailable" >&2; exit 1; }
  for a in "$@"; do [[ "$a" == body=@* ]] && cp "\${a#body=@}" "$FAKE/artifact.md"; done
elif [[ "$args" == *"-X PATCH"* ]]; then
  for a in "$@"; do [[ "$a" == body=@* ]] && cp "\${a#body=@}" "$FAKE/patched.md"; done
elif [[ "$args" == *"issues/comments/"* ]]; then
  cat "$FAKE/previous.md"
elif [[ "$args" == *"--paginate"* ]]; then
  cat "$FAKE/id"
else
  for a in "$@"; do [[ "$a" == body=@* ]] && cp "\${a#body=@}" "$FAKE/posted.md"; done
fi
`;

const FROM = "a".repeat(40);
const HEAD = "b".repeat(40);
const MARKER = "<!-- adversarial-review -->";
const passed = (sha) =>
  evaluate({
    role: "adversarial",
    mode: "review",
    accepted: false,
    sha,
    findings: JSON.stringify({ summary: "ok", findings: [] }),
  }).body;

function finish({
  mode,
  outcome = "skipped",
  previous = "",
  carriedFrom = "",
  findings = "",
  cwd = undefined,
  putFails = false,
  turns = undefined,
  maxTurns = "",
  answer = undefined,
}) {
  const fake = mkdtempSync(join(tmpdir(), "review-finish-"));
  writeFileSync(join(fake, "gh"), FAKE_GH);
  chmodSync(join(fake, "gh"), 0o755);
  writeFileSync(join(fake, "id"), previous ? "123\n" : "");
  writeFileSync(join(fake, "previous.md"), previous);
  const execution = join(fake, "execution.json");
  if (turns !== undefined)
    writeFileSync(
      execution,
      JSON.stringify([{ type: "system" }, { type: "result", num_turns: turns, ...answer }]),
    );
  const result = spawnSync(
    "bash",
    ["-eo", "pipefail", "-c", runScript(ACTION_DIR, "Gate and comment")],
    {
      encoding: "utf8",
      cwd,
      env: {
        ...cleanGitEnv(),
        PATH: `${fake}:${process.env.PATH}`,
        FAKE: fake,
        RUNNER_TEMP: fake,
        GITHUB_OUTPUT: join(fake, "output"),
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_REPOSITORY: "o/r",
        GH_TOKEN: "x",
        PR: "7",
        ROLE: "adversarial",
        MARKER,
        MODE_IN: mode,
        REASON_IN: "",
        OUTCOME: outcome,
        ACCEPTED: "false",
        FINDINGS: findings,
        EXECUTION_FILE: turns === undefined ? "" : execution,
        MAX_TURNS: maxTurns,
        SHA: HEAD,
        CARRIED_FROM: carriedFrom,
        ...(putFails ? { FAKE_PUT_FAIL: "1" } : {}),
      },
    },
  );
  const comment = ["patched.md", "posted.md"]
    .map((f) => join(fake, f))
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f, "utf8"))[0];
  const read = (f) => (existsSync(join(fake, f)) ? readFileSync(join(fake, f), "utf8") : null);
  return {
    status: result.status,
    comment: comment ?? "",
    stderr: result.stderr,
    artifact: read("artifact.md"),
    putArgs: read("put-args"),
    output: read("output"),
  };
}

describe("agent-review-finish: Gate and comment", () => {
  it("GivenACarriedPassingVerdict_WhenFinished_ThenTheCheckPassesAndTheCommentMovesToTheHead", () => {
    const result = finish({ mode: "carried", previous: passed(FROM), carriedFrom: FROM });
    expect(result.status).toBe(0);
    expect(result.comment).toContain(`<!-- reviewed-sha: ${HEAD} -->`);
    expect(result.comment).toContain(`Carried forward from ${FROM} to ${HEAD}`);
  });

  it("GivenACarriedVerdictOnAnotherCommit_WhenFinished_ThenTheCheckFailsAsNotReviewed", () => {
    const result = finish({ mode: "carried", previous: passed(HEAD), carriedFrom: FROM });
    expect(result.status).toBe(1);
    expect(result.comment).toContain("not reviewed");
  });

  it("GivenCarriedModeWithNoEarlierComment_WhenFinished_ThenTheCheckFails", () => {
    const result = finish({ mode: "carried", carriedFrom: FROM });
    expect(result.status).toBe(1);
    expect(result.comment).toContain("not reviewed");
  });

  it("GivenARunPastItsTurnLimit_WhenFinished_ThenTheCommentNamesTheLimitAndTheCheckFails", () => {
    const result = finish({ mode: "review", outcome: "failure", turns: 41, maxTurns: "40" });
    expect(result.status).toBe(1);
    expect(result.comment).toContain("used 41 turns, at or past its limit of 40");
    expect(result.comment).not.toContain("quota, outage");
  });

  it.each([
    { turns: 12, maxTurns: "40" },
    { turns: 41, maxTurns: "" },
    { turns: "x", maxTurns: "40" },
    { turns: undefined, maxTurns: "40" },
  ])("GivenAFailedRunNotKnownPastItsLimit_%o_WhenFinished_ThenTheGeneralReasonStays", (run) => {
    const result = finish({ mode: "review", outcome: "failure", ...run });
    expect(result.status).toBe(1);
    expect(result.comment).toContain("quota, outage or error");
  });

  describe("AI-1447: a review that finished past its turn limit", () => {
    const answered = (structured_output, over = {}) =>
      finish({
        mode: "review",
        outcome: "failure",
        turns: 41,
        maxTurns: "40",
        answer: { subtype: "success", is_error: false, structured_output, ...over },
      });
    const blocker = {
      summary: "s",
      findings: [
        { severity: "blocker", kind: "authz", title: "Hole", scenario: "a", recommendation: "r" },
      ],
    };

    it("GivenACleanAnswer_WhenFinished_ThenTheCheckPassesAndTheFindingsAreHandedOn", () => {
      const clean = { summary: "ok", findings: [] };
      const result = answered(clean);
      expect(result.status).toBe(0);
      expect(result.comment).toContain(`<!-- reviewed-sha: ${HEAD} -->`);
      expect(result.output).toBe(`recovered-findings=${JSON.stringify(clean)}\n`);
    });

    it("GivenABlockingAnswer_WhenFinished_ThenTheCheckFailsWithTheFinding", () => {
      const result = answered(blocker);
      expect(result.status).toBe(1);
      expect(result.comment).toContain("| blocker | Hole |");
      expect(result.output).toContain("Hole");
    });

    it.each([
      ["was cut off", { subtype: "error_max_turns" }],
      ["does not match the schema", { structured_output: { findings: [] } }],
    ])("GivenAnAnswerThat %s_WhenFinished_ThenNotReviewed", (_, over) => {
      const result = answered(blocker, over);
      expect(result.status).toBe(1);
      expect(result.comment).toContain("not reviewed");
      expect(result.output).toBeNull();
    });
  });

  it("GivenAnAgentRunThatFailed_WhenFinished_ThenTheCheckFails", () => {
    const result = finish({ mode: "review", outcome: "failure" });
    expect(result.status).toBe(1);
    expect(result.comment).toContain("the agent run failed");
  });

  it("GivenASkipByDesign_WhenFinished_ThenTheCheckPasses", () => {
    expect(finish({ mode: "skipped" }).status).toBe(0);
  });

  describe("AI-972 (ADR-0593): full report as a pull request artifact", () => {
    const shouldFix = JSON.stringify({
      summary: "Reviewed the pager.",
      findings: [
        {
          severity: "should-fix",
          kind: "edge-case",
          title: "Last page",
          file: "src/a.ts",
          scenario: "line one\nline two",
          recommendation: "r",
        },
      ],
    });

    it("GivenACompletedReview_WhenFinished_ThenTheReportIsPublishedOnTheHeadAndLinked", () => {
      const result = finish({ mode: "review", outcome: "success", findings: shouldFix });
      expect(result.status).toBe(1);
      expect(result.putArgs).toContain("repos/o/r/pulls/7/artifacts/adversarial-review");
      expect(result.putArgs).toContain(`commit_oid=${HEAD}`);
      expect(result.putArgs).toContain("type=generic");
      expect(result.artifact).toContain("line one\nline two");
      expect(result.artifact).toContain("Reviewed the pager.");
      expect(result.comment).toContain("Full report: `adversarial-review` for bbbbbbb");
      expect(result.comment).toContain("https://github.com/o/r/pull/7/artifacts");
      expect(result.comment).toContain("| should-fix | Last page |");
    });

    it("GivenGitHubRefusesThePublish_WhenFinished_ThenTheCommentSaysSoAndTheVerdictStands", () => {
      const result = finish({
        mode: "review",
        outcome: "success",
        findings: JSON.stringify({ summary: "", findings: [] }),
        putFails: true,
      });
      expect(result.status).toBe(0);
      expect(result.comment).toContain("Full report not published (HTTP 503");
      expect(result.comment).not.toContain("review-report-link");
    });

    it("GivenNoCompletedReview_WhenFinished_ThenNothingIsPublished", () => {
      const result = finish({ mode: "review", outcome: "failure" });
      expect(result.putArgs).toBeNull();
      expect(result.comment).not.toContain("Full report");
    });
  });

  describe("AI-684 (ADR-0562): platform findings in a managed repo", () => {
    /** A checkout whose HEAD changes `changed` on top of its base, as the PR's merge commit does. */
    const checkout = (changed) => {
      const dir = mkdtempSync(join(tmpdir(), "review-finish-repo-"));
      const git = (...args) =>
        spawnSync("git", args, { cwd: dir, env: cleanGitEnv(), encoding: "utf8" });
      git("init", "-q");
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "base",
      );
      for (const path of changed) {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), "x\n");
      }
      git("add", "-A");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pr");
      return dir;
    };
    const blocker = JSON.stringify({
      summary: "s",
      findings: [
        {
          severity: "blocker",
          title: "t",
          file: "scripts/eslint-split.mjs",
          scenario: "s",
          recommendation: "r",
        },
      ],
    });

    it("GivenABlockerOnAnUnchangedPlatformFile_WhenFinished_ThenTheCheckPasses", () => {
      const result = finish({
        mode: "review",
        outcome: "success",
        findings: blocker,
        cwd: checkout(["src/a.ts"]),
      });
      expect(result.status).toBe(0);
      expect(result.comment).toContain("**Platform findings (1)**");
    });

    it("GivenTheSameBlockerOnAPlatformFileThePrChanged_WhenFinished_ThenTheCheckFails", () => {
      const result = finish({
        mode: "review",
        outcome: "success",
        findings: blocker,
        cwd: checkout(["scripts/eslint-split.mjs"]),
      });
      expect(result.status).toBe(1);
      expect(result.comment).not.toContain("Platform findings");
    });

    it("GivenNoReadableDiff_WhenFinished_ThenEveryFindingCountsAsBefore", () => {
      const result = finish({
        mode: "review",
        outcome: "success",
        findings: blocker,
        cwd: mkdtempSync(join(tmpdir(), "review-finish-nogit-")),
      });
      expect(result.status).toBe(1);
    });
  });
});

describe("the review workflows' turn limit (AI-1446)", () => {
  it.each(["security", "adversarial"])(
    "GivenThe_%s_Workflow_WhenRead_ThenTheFinishStepIsToldTheAgentsOwnLimit",
    (role) => {
      const text = readFileSync(join(ROOT, `.github/workflows/${role}-review.yml`), "utf8");
      expect(/--max-turns (\d+)/.exec(text)?.[1]).toBe("100");
      expect(/max-turns: "(\d+)"/.exec(text)?.[1]).toBe("100");
      // AI-1447: an answer kept past the limit is also recorded.
      expect(text).toMatch(/^ {6}findings: .*steps\.finish\.outputs\.recovered-findings/m);
      expect(text).toContain("        id: finish\n");
    },
  );

  it("GivenTheReviewsFromMain_WhenRead_ThenTheCollectStepIsToldTheAgentsOwnLimit", () => {
    const text = readFileSync(join(ROOT, ".github/workflows/review-dispatch-run.yml"), "utf8");
    expect(/--max-turns (\d+)/.exec(text)?.[1]).toBe("100");
    expect(/MAX_TURNS: "(\d+)"/.exec(text)?.[1]).toBe("100");
  });
});
