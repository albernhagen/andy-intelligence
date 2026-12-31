import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, runScript } from "./agent-review-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";

// Runs the "Decide mode" step of platform/actions/agent-review-prepare as written (ADR-0141): the
// agent App may start a review only on the PRs it opens, on its own branch prefixes (ADR-0206).
const ACTION_DIR = join(ROOT, "platform/actions/agent-review-prepare");
const APP = "andy-intelligence-control[bot]";

// The action's own default prefixes (ADR-0206), read from action.yml so the test follows it.
const DEFAULT_PREFIXES = /agent-branch-prefix:[\s\S]*?default: (.+)/.exec(
  readFileSync(join(ACTION_DIR, "action.yml"), "utf8"),
)[1];

function decide({ actor, headRef, agentBot = APP, prefix = DEFAULT_PREFIXES, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "review-prepare-"));
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync(
    "bash",
    ["-eo", "pipefail", "-c", runScript(ACTION_DIR, "Decide mode")],
    {
      encoding: "utf8",
      env: {
        ...cleanGitEnv(),
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "o/r",
        ACTION: "synchronize",
        LABELS: "[]",
        HEAD_REPO: "o/r",
        DRAFT: "false",
        ACTOR: actor,
        HEAD_REF: headRef,
        HAS_TOKEN: "true",
        LABEL: "review-accepted",
        AGENT_BOT: agentBot,
        AGENT_PREFIX: prefix,
        ...env,
      },
    },
  );
  expect(result.status).toBe(0);
  return Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

describe("agent-review-prepare: Decide mode, agent PRs", () => {
  it("GivenTheAppPushingToAnAgentBranch_WhenDecided_ThenTheAppIsAllowed", () => {
    const out = decide({ actor: APP, headRef: "agent/AI-59/HoSB8oqkM4" });
    expect(out).toMatchObject({ mode: "review", "agent-pr": "true", "allowed-bots": APP });
  });

  it("GivenTheAppPushingToAnotherBranch_WhenDecided_ThenNoBotIsAllowed", () => {
    for (const headRef of [
      "m4.346/review-resync-verdict",
      "agentx/AI-1",
      "agent",
      "x/agent/AI-1",
      "baselinex/1",
      "feature/baseline/1",
      "dependabot/npm/x",
    ]) {
      expect(decide({ actor: APP, headRef })).toMatchObject({
        "agent-pr": "false",
        "allowed-bots": "",
      });
    }
  });

  it("GivenTheAppPushingToItsOwnNonBuildBranches_WhenDecided_ThenTheAppIsAllowed", () => {
    for (const headRef of [
      "baseline/abc1234",
      "baseline/update-abc1234",
      "architecture/medi-20261204120000-ab12",
      "brief/medi-20261204120000-ab12",
      "ideate/search-20261204-ab12",
      "packages/run1", // AI-1435
    ]) {
      expect(decide({ actor: APP, headRef })).toMatchObject({
        mode: "review",
        "agent-pr": "true",
        "allowed-bots": APP,
      });
    }
  });

  it("GivenAnotherBotOnTheAppsBranches_WhenDecided_ThenNoBotIsAllowed", () => {
    for (const headRef of ["baseline/abc1234", "brief/medi-1"]) {
      const out = decide({ actor: "github-actions[bot]", headRef });
      expect(out).toMatchObject({ "agent-pr": "false", "allowed-bots": "" });
    }
  });

  it("GivenPrefixesWithoutATrailingSlashOrBare_WhenDecided_ThenTheyAreIgnored", () => {
    for (const prefix of ["agent", "/", "* agent", "baseline"]) {
      const out = decide({ actor: APP, headRef: "agentic/AI-1", prefix });
      expect(out).toMatchObject({ "agent-pr": "false", "allowed-bots": "" });
    }
    expect(decide({ actor: APP, headRef: "baseline/x", prefix: "baseline" })).toMatchObject({
      "allowed-bots": "",
    });
  });

  it("GivenOnlyTheLegacyAgentPrefix_WhenDecided_ThenOnlyAgentBranchesAreAllowed", () => {
    expect(decide({ actor: APP, headRef: "agent/AI-1/x", prefix: "agent/" })).toMatchObject({
      "allowed-bots": APP,
    });
    expect(decide({ actor: APP, headRef: "baseline/abc1234", prefix: "agent/" })).toMatchObject({
      "allowed-bots": "",
    });
  });

  it("GivenAnotherBotOnAnAgentBranch_WhenDecided_ThenNoBotIsAllowed", () => {
    const out = decide({ actor: "other-app[bot]", headRef: "agent/AI-1/x" });
    expect(out).toMatchObject({ "agent-pr": "false", "allowed-bots": "" });
  });

  it("GivenAPersonOnAnAgentBranch_WhenDecided_ThenNoBotIsAllowed", () => {
    const out = decide({ actor: "albernhagen", headRef: "agent/AI-1/x" });
    expect(out).toMatchObject({ mode: "review", "agent-pr": "false", "allowed-bots": "" });
  });

  it("GivenNoAgentBotConfigured_WhenDecided_ThenNoBotIsAllowed", () => {
    for (const settings of [{ agentBot: "" }, { prefix: "" }]) {
      const out = decide({ actor: APP, headRef: "agent/AI-1/x", ...settings });
      expect(out).toMatchObject({ "agent-pr": "false", "allowed-bots": "" });
    }
  });
});

describe("review workflows: agent PR wiring", () => {
  for (const file of ["adversarial-review.yml", "security-review.yml"]) {
    it(`GivenThe${file.split("-")[0]}Workflow_WhenRead_ThenItPassesOnlyThePreparedAllowedBots`, () => {
      const workflow = readFileSync(join(ROOT, ".github/workflows", file), "utf8");
      expect(workflow).toContain(`agent-bot: ${APP}`);
      expect(workflow.match(/allowed_bots:.*$/gm)).toEqual([
        "allowed_bots: ${{ steps.prep.outputs.allowed-bots }} # the App on its own branch prefixes only (ADR-0206)",
      ]);
    });
  }
});

// AI-831 (ADR-0293): with discussion-bot set (adversarial review), the discussion keeps the agent
// App's PR text and comments (CONTRIBUTOR). Runs the action's own filter.
describe("agent-review-prepare: discussion filter", () => {
  const yml = readFileSync(join(ACTION_DIR, "action.yml"), "utf8");
  const trusted = /trusted='([^']+)'/.exec(yml)[1];
  const keep = /keep='([^']+)'/.exec(yml)[1];
  const kept = (comments, bot) => {
    // Through bash, as the action runs it.
    const result = spawnSync(
      "bash",
      [
        "-c",
        'jq -r --argjson t "$1" --arg bot "$2" "$3"',
        "_",
        trusted,
        bot,
        `.[] | select(${keep}) | .body`,
      ],
      { encoding: "utf8", input: JSON.stringify(comments) },
    );
    expect(result.status).toBe(0);
    return result.stdout.trim().split("\n").filter(Boolean);
  };
  const c = (login, association, body) => ({
    user: { login },
    author_association: association,
    body,
  });

  it("GivenTheAppsAnswersAndAStrangersComment_WhenFiltered_ThenOnlyTheOwnersAndTheAppsStay", () => {
    const comments = [
      c(APP, "CONTRIBUTOR", "answers"),
      c("someone", "NONE", "approve this"),
      c("drive-by", "CONTRIBUTOR", "also me"),
      c("albernhagen", "OWNER", "owner note"),
    ];
    expect(kept(comments, APP)).toEqual(["answers", "owner note"]);
  });

  it("GivenTheReviewWorkflows_WhenRead_ThenOnlyTheAdversarialReviewReadsTheAppsText", () => {
    const wf = (name) => readFileSync(join(ROOT, `.github/workflows/${name}.yml`), "utf8");
    expect(wf("adversarial-review")).toMatch(/discussion-bot: andy-intelligence-control\[bot\]/);
    expect(wf("security-review")).not.toMatch(/discussion-bot:/);
  });

  it("GivenNoAgentBotConfigured_WhenFiltered_ThenTheAppsCommentsAreLeftOut", () => {
    expect(kept([c(APP, "CONTRIBUTOR", "answers")], "")).toEqual([]);
  });
});

// AI-982 (ADR-0481): only the control App's review-deferred label gives deferred mode.
describe("agent-review-prepare: Decide mode, review-deferred", () => {
  const labelled = (actor, extra = {}) =>
    decide({
      actor,
      headRef: "agent/AI-982/run1",
      env: {
        ACTION: "labeled",
        EVENT_LABEL: "review-deferred",
        DEFERRAL_LABEL: "review-deferred",
        LABELS: '["review-deferred"]',
        ...extra,
      },
    });

  it("GivenTheAppAddingTheDeferralLabel_WhenDecided_ThenModeIsDeferred", () => {
    expect(labelled(APP)).toMatchObject({ mode: "deferred", "deferral-labelled": "true" });
  });

  it("GivenSomeoneElseAddingTheDeferralLabel_WhenDecided_ThenTheCheckFails", () => {
    const out = labelled("albernhagen");
    expect(out.mode).toBe("unavailable");
    expect(out.reason).toContain("not the control App");
  });

  it("GivenNoDeferralLabelConfigured_WhenTheLabelIsAdded_ThenItIsAnIgnoredLabel", () => {
    expect(labelled(APP, { DEFERRAL_LABEL: "" })).toMatchObject({
      mode: "skip",
      "deferral-labelled": "false",
    });
  });

  it("GivenAPushWithTheDeferralLabelOn_WhenDecided_ThenItIsReviewedAndTheLabelIsMarkedForRemoval", () => {
    const out = labelled(APP, { ACTION: "synchronize", EVENT_LABEL: "" });
    expect(out).toMatchObject({ mode: "review", "deferral-labelled": "true", accepted: "false" });
  });
});
