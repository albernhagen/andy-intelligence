import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, runScript } from "./agent-review-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";
import { decide, gitRunner, outputLines, passingVerdict, reviewedSha } from "./review-carry.mjs";

const BOT = { name: "andy-intelligence-control[bot]", email: "bot@users.noreply.github.com" };
const DEV = { name: "dev", email: "dev@example.com" };

/** A throwaway repo: main with a file, a PR branch that edits it, then main moves on. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "review-carry-"));
  const raw = gitRunner(dir);
  const as = (who) => (args, input) =>
    raw(["-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`, ...args], input);
  const dev = as(DEV);
  const bot = as(BOT);
  const write = (file, text) => writeFileSync(join(dir, file), text);
  const commit = (git, msg) => {
    git(["add", "-A"]);
    git(["commit", "-q", "-m", msg]);
    return git(["rev-parse", "HEAD"]);
  };
  dev(["init", "-q", "-b", "main"]);
  write("app.js", "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n");
  write("other.js", "a\n");
  write("logo.bin", Buffer.from([0, 1, 2]));
  commit(dev, "base");
  dev(["checkout", "-q", "-b", "pr"]);
  write("app.js", "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight changed by the PR\n");
  write("logo.bin", Buffer.from([0, 1, 3]));
  const reviewed = commit(dev, "pr change");
  dev(["checkout", "-q", "main"]);
  write("other.js", "a\nb from main\n");
  const mainTip = commit(dev, "main moves on");
  dev(["update-ref", "refs/remotes/origin/main", mainTip]);
  dev(["checkout", "-q", "pr"]);
  const chmod = (file, mode) => chmodSync(join(dir, file), mode);
  return { dir, raw, dev, bot, write, chmod, commit, reviewed, mainTip };
}

const verdict = (sha, heading = "✅ Adversarial review: no blocker findings") =>
  `<!-- adversarial-review -->\n<!-- reviewed-sha: ${sha} -->\n### ${heading}\n\nblocker 0`;

/** The App merges main into the PR, as GitHub's update-branch does. */
function botMerge(r, { extraEdit, also } = {}) {
  r.bot(["merge", "-q", "--no-ff", "--no-commit", "main"]);
  if (extraEdit) r.write("app.js", extraEdit);
  if (also) also(r);
  return r.commit(r.bot, "Merge branch 'main' into pr");
}

describe("reviewedSha and passingVerdict", () => {
  const sha = "c".repeat(40);

  it("GivenAVerdictComment_WhenRead_ThenItsShaIsReturned", () => {
    expect(reviewedSha(verdict(sha))).toBe(sha);
  });

  it("GivenANotReviewedComment_WhenRead_ThenThereIsNoSha", () => {
    expect(
      reviewedSha("<!-- adversarial-review -->\n### ⚠️ Adversarial review: not reviewed"),
    ).toBe(null);
  });

  it("GivenAPassOnTheSameSha_WhenChecked_ThenItPasses", () => {
    expect(passingVerdict(verdict(sha), sha)).toBe(true);
  });

  it("GivenABlockedOrLabelAcceptedVerdict_WhenChecked_ThenItDoesNotPass", () => {
    expect(passingVerdict(verdict(sha, "❌ Adversarial review: 1 blocker"), sha)).toBe(false);
    expect(passingVerdict(verdict(sha, "⚠️ Adversarial review: 1 blocker, accepted"), sha)).toBe(
      false,
    );
  });

  it("GivenAPassOnAnotherSha_WhenChecked_ThenItDoesNotPass", () => {
    expect(passingVerdict(verdict(sha), "d".repeat(40))).toBe(false);
  });
});

describe("decide", () => {
  it("GivenABotAuthoredMergeOfMainThatLeavesThePrDiffUnchanged_WhenDecided_ThenTheVerdictCarries", () => {
    const r = repo();
    const head = botMerge(r);
    expect(r.raw(["log", "-1", "--format=%an", head])).toBe(BOT.name);
    const result = decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" });
    expect(result).toEqual({ carry: true, from: r.reviewed });
    expect(outputLines(result)).toEqual(["mode=carried", `carried-from=${r.reviewed}`]);
  });

  it("GivenABotAuthoredMergeThatAlsoChangesThePrDiff_WhenDecided_ThenTheAgentReviewsIt", () => {
    const r = repo();
    const head = botMerge(r, {
      extraEdit: "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight changed by the PR\nsneaked in\n",
    });
    const result = decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" });
    expect(result).toEqual({
      carry: false,
      review: true,
      reason: "its merge changed the PR's own diff",
    });
    expect(outputLines(result)).toEqual([
      "mode=review",
      "merge-review=true",
      "merge-reason=its merge changed the PR's own diff",
    ]);
  });

  it("GivenAWhitespaceOnlyChangeInTheMerge_WhenDecided_ThenNothingCarries", () => {
    const r = repo();
    const head = botMerge(r, {
      extraEdit: "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight changed by the PR \n",
    });
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" }).carry).toBe(
      false,
    );
  });

  it("GivenAModeOnlyChangeInTheMerge_WhenDecided_ThenNothingCarries", () => {
    const r = repo();
    const head = botMerge(r, { also: (x) => x.chmod("app.js", 0o755) });
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" })).toEqual({
      carry: false,
      review: true,
      reason: "its merge changed the PR's own diff",
    });
  });

  it("GivenABinaryChangeInTheMerge_WhenDecided_ThenNothingCarries", () => {
    const r = repo();
    const head = botMerge(r, { also: (x) => x.write("logo.bin", Buffer.from([0, 1, 4])) });
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" })).toEqual({
      carry: false,
      review: true,
      reason: "its merge changed the PR's own diff",
    });
  });

  it("GivenABotCommitThatIsNotAMerge_WhenDecided_ThenItIsNotReviewed", () => {
    const r = repo();
    r.write("app.js", "rewritten\n");
    const head = r.commit(r.bot, "not a merge");
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" })).toEqual({
      carry: false,
      review: false,
      reason: "its commit is not a merge of the base branch",
    });
  });

  it("GivenAnUnreviewedCommitBeforeTheBotMerge_WhenDecided_ThenNothingCarries", () => {
    const r = repo();
    r.write("app.js", "unreviewed\n");
    r.commit(r.dev, "pushed but never reviewed");
    const head = botMerge(r);
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" })).toEqual({
      carry: false,
      review: true,
      reason: "its merge does not sit on the reviewed commit",
    });
  });

  it("GivenAMergeOfABranchThatIsNotOnMain_WhenDecided_ThenItIsNotReviewed", () => {
    const r = repo();
    r.dev(["checkout", "-q", "-b", "side", "main"]);
    r.write("other.js", "side\n");
    r.commit(r.dev, "side change");
    r.dev(["checkout", "-q", "pr"]);
    r.bot(["merge", "-q", "--no-ff", "--no-commit", "side"]);
    const head = r.commit(r.bot, "Merge side");
    expect(decide({ git: r.raw, previous: verdict(r.reviewed), head, baseRef: "main" })).toEqual({
      carry: false,
      review: false,
      reason: "it merged a commit that is not on main",
    });
  });

  it("GivenAFailedEarlierVerdict_WhenDecided_ThenNothingCarries", () => {
    const r = repo();
    const head = botMerge(r);
    const previous = verdict(r.reviewed, "❌ Adversarial review: 1 blocker");
    expect(decide({ git: r.raw, previous, head, baseRef: "main" })).toEqual({
      carry: false,
      review: true,
      reason: "the earlier verdict did not pass",
    });
  });

  it("GivenNoEarlierReview_WhenDecided_ThenTheAgentReviewsIt", () => {
    const r = repo();
    const head = botMerge(r);
    expect(decide({ git: r.raw, previous: "", head, baseRef: "main" })).toEqual({
      carry: false,
      review: true,
      reason: "there is no earlier review to carry forward",
    });
  });

  it("GivenABotCommitThatIsNotAMerge_WhenOutput_ThenTheCheckFailsAsNotReviewed", () => {
    const r = repo();
    r.write("app.js", "rewritten\n");
    const head = r.commit(r.bot, "not a merge");
    const lines = outputLines(decide({ git: r.raw, previous: "", head, baseRef: "main" }));
    expect(lines[0]).toBe("mode=unavailable");
    expect(lines).not.toContain("merge-review=true");
  });
});

// Runs the "Carry the verdict over a re-sync merge" step of agent-review-prepare as written, with
// `gh` stubbed to find no earlier comment (ADR-0281).
describe("agent-review-prepare: Carry step", () => {
  function carryStep(r, head) {
    const tmp = mkdtempSync(join(tmpdir(), "carry-step-"));
    writeFileSync(join(tmp, "gh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(tmp, "gh"), 0o755);
    const output = join(tmp, "output");
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        runScript(
          join(ROOT, "platform/actions/agent-review-prepare"),
          "Carry the verdict over a re-sync merge",
        ),
      ],
      {
        cwd: r.dir,
        encoding: "utf8",
        env: {
          ...cleanGitEnv(),
          PATH: `${tmp}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          RUNNER_TEMP: tmp,
          PR: "1",
          MARKER: "<!-- adversarial-review -->",
          HEAD_SHA: head,
          BASE_REF: "main",
          BASELINE: ROOT,
          RESYNC_BOT: BOT.name,
        },
      },
    );
    expect(result.status).toBe(0);
    return readFileSync(output, "utf8").trim().split("\n");
  }

  it("GivenTheAppMergedMainWithNoEarlierReview_WhenRun_ThenTheAppMayStartTheReview", () => {
    const r = repo();
    const lines = carryStep(r, botMerge(r));
    expect(lines).toEqual(
      expect.arrayContaining(["mode=review", "merge-review=true", `allowed-bots=${BOT.name}`]),
    );
  });

  it("GivenTheAppPushedACommitThatIsNotAMerge_WhenRun_ThenNoBotIsAllowed", () => {
    const r = repo();
    r.write("app.js", "rewritten\n");
    const lines = carryStep(r, r.commit(r.bot, "not a merge"));
    expect(lines[0]).toBe("mode=unavailable");
    expect(lines.some((l) => l.startsWith("allowed-bots="))).toBe(false);
  });
});

// Runs the "Prepare review inputs" step as written for a merge review (ADR-0281), `gh` stubbed to
// return `previous` as this role's earlier comment.
const LIVE_BODY = "Fixed description, read live";
describe("agent-review-prepare: Prepare step, merge review", () => {
  function prepStep(r, head, previous) {
    const tmp = mkdtempSync(join(tmpdir(), "prep-step-"));
    writeFileSync(join(tmp, "previous.md"), previous);
    writeFileSync(
      join(tmp, "gh"),
      `#!/bin/sh\ncase "$*" in *github-actions*) cat "${join(tmp, "previous.md")}" ;; *pulls/1\\ *) echo "${LIVE_BODY}" ;; esac\n`,
    );
    chmodSync(join(tmp, "gh"), 0o755);
    const output = join(tmp, "output");
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        runScript(join(ROOT, "platform/actions/agent-review-prepare"), "Prepare review inputs"),
      ],
      {
        cwd: r.dir,
        encoding: "utf8",
        env: {
          ...cleanGitEnv(),
          PATH: `${tmp}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "o/r",
          PR: "1",
          BASE_REF: "main",
          HEAD_SHA: head,
          PR_BODY: "",
          PR_AUTHOR: "dev",
          PR_ASSOC: "OWNER",
          PROCEDURE: "platform/procedures/adversarial-review.md",
          SCHEMA: "platform/procedures/adversarial-review.schema.json",
          CONTEXT_FILES: "",
          MARKER: "<!-- adversarial-review -->",
          INCREMENTAL: "true",
          BASELINE: ROOT,
          LOCAL: "false",
          MERGE_REVIEW: "true",
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return join(r.dir, ".review");
  }

  /** The App merges main into the PR, resolving a conflict on other.js its own way. */
  function conflictMerge(r) {
    r.write("other.js", "a\nPR side\n");
    const reviewed = r.commit(r.dev, "pr touches other.js");
    r.bot(["merge", "-q", "--no-ff", "--no-commit", "-s", "ours", "main"]);
    r.write("other.js", "a\nresolved by the App\n");
    return { reviewed, head: r.commit(r.bot, "Merge branch 'main' into pr") };
  }

  it("GivenTheLastReviewCoveredTheMergesFirstParent_WhenPrepared_ThenTheMergeResolutionIsGiven", () => {
    const r = repo();
    const { reviewed, head } = conflictMerge(r);
    const dir = prepStep(r, head, verdict(reviewed, "❌ Adversarial review: 1 blocker"));
    const diff = readFileSync(join(dir, "merge-resolution.diff"), "utf8");
    expect(diff).toContain("resolved by the App");
    expect(existsSync(join(dir, "new-commits.diff"))).toBe(false);
  });

  it("GivenTheDescriptionWasEdited_WhenPrepared_ThenTheLiveDescriptionIsReviewed", () => {
    // AI-1240 (ADR-0648): a re-run replays the old event, so the description is read live.
    const r = repo();
    const { head } = conflictMerge(r);
    const dir = prepStep(r, head, verdict(r.reviewed));
    expect(readFileSync(join(dir, "discussion.md"), "utf8")).toContain(LIVE_BODY);
  });

  it("GivenTheLastReviewWasOfAnotherCommit_WhenPrepared_ThenTheWholePrIsReviewed", () => {
    const r = repo();
    const { head } = conflictMerge(r);
    const dir = prepStep(r, head, verdict(r.reviewed));
    expect(existsSync(join(dir, "merge-resolution.diff"))).toBe(false);
    expect(existsSync(join(dir, "new-commits.diff"))).toBe(false);
  });
});
