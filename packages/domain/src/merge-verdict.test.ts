import {
  type ChangedFile,
  type MergeMode,
  MergeModeChoice,
  type ReviewFinding,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  highRiskFiles,
  keptFiles,
  mergeVerdict,
  openFindingsOn,
  type MergeFacts,
} from "./merge-verdict";

const file = (path: string, previousPath?: string): ChangedFile =>
  ({ path, ...(previousPath ? { previousPath } : {}) }) as ChangedFile;

/** A clean PR touching one plain product file. */
const clean = (over: Partial<MergeFacts> = {}): MergeFacts => ({
  gateClean: true,
  files: { items: [file("apps/web/src/pages/BoardPage.tsx")], complete: true },
  labels: [],
  upToDate: true,
  conflicts: false,
  openFindings: 0,
  readyForReview: true,
  mainChecks: { state: "passed", failing: [] },
  headPassesMainRed: false,
  ...over,
});

describe("mergeVerdict", () => {
  // AI-1453 (ADR-0718): a build may edit `infra/`, so no mode and no Autopilot may merge it.
  describe.each(["infra/control-plane/main.tf", "apps/api/infra/main.tf", "template/infra/a.tf"])(
    "a clean PR changing %s",
    (path) => {
      it.each<[MergeMode, boolean]>([
        ["manual", false],
        ["low-risk", false],
        ["all-clean", false],
        ["low-risk", true],
        ["all-clean", true],
      ])("GivenMode %s AndAutopilot %s_WhenJudged_ThenItWaitsForAndy", (mode, autopilot) => {
        const v = mergeVerdict(
          clean({ files: { items: [file(path)], complete: true }, autopilot }),
          mode,
        );
        expect(v.verdict).toBe("wait");
        expect(v.keptFiles).toEqual([path]);
      });
    },
  );

  // AI-1506 (ADR-0748): the files that grant access wait for Andy in every mode and on Autopilot.
  describe.each([
    "scripts/executor-sandbox.mjs",
    "scripts/executor-publish.mjs",
    "apps/api/src/auth.ts",
    "apps/api/src/project-access.ts",
    "apps/api/src/github/token.ts",
    "apps/api/src/github/agent-token-sync.ts",
    "apps/api/src/github/run-gate.ts",
    "apps/api/src/github/run-gate-sweep.ts",
    "packages/domain/src/run-gate.ts",
    "platform/executor/profile.json",
    "apps/api/src/firebase.ts",
    "apps/api/src/mcp/oauth.ts",
    "apps/api/src/mcp/tokens.ts",
    "apps/api/src/mcp/endpoint.ts",
  ])("a clean PR changing %s", (path) => {
    it.each<[MergeMode, boolean]>([
      ["manual", false],
      ["low-risk", false],
      ["all-clean", false],
      ["low-risk", true],
      ["all-clean", true],
    ])("GivenMode %s AndAutopilot %s_WhenJudged_ThenItWaitsForAndy", (mode, autopilot) => {
      const v = mergeVerdict(
        clean({ files: { items: [file(path)], complete: true }, autopilot }),
        mode,
      );
      expect(v).toMatchObject({ verdict: "wait", keptFiles: [path] });
      expect(v.reasons).toContain("kept_path");
    });
  });

  it("GivenTheRestOfTheGitHubFolder_WhenAllClean_ThenItMerges", () => {
    const items = ["apps/api/src/github/webhooks.ts", "apps/api/src/github/settings-rollout.ts"];
    const v = mergeVerdict(
      clean({ files: { items: items.map((p) => file(p)), complete: true } }),
      "all-clean",
    );
    expect(v).toMatchObject({ verdict: "merge", keptFiles: [] });
  });

  it("GivenOwnerApproval_WhenACleanPrTouchesAKeptPathInManualModeWithAnAcceptedLabel_ThenItMerges", () => {
    const v = mergeVerdict(
      clean({
        files: { items: [file(".github/workflows/ci.yml")], complete: true },
        labels: ["review-accepted"],
      }),
      "manual",
      { ownerApproval: true },
    );
    expect(v).toMatchObject({
      verdict: "merge",
      reasons: [],
      keptFiles: [".github/workflows/ci.yml"],
    });
  });

  it.each<MergeMode | null>([null, "manual", "low-risk"])(
    "GivenOwnerApproval_WhenTheModeIs %s_ThenTheModeAndHighRiskPathsAreWaived",
    (mode) => {
      const v = mergeVerdict(
        clean({ files: { items: [file("infra/control-plane/main.tf")], complete: true } }),
        mode,
        { ownerApproval: true },
      );
      expect(v.verdict).toBe("merge");
    },
  );

  it("GivenOwnerApproval_WhenThePrIsNotCleanBehindOrMainIsRed_ThenItStillWaitsWithThoseReasons", () => {
    const v = mergeVerdict(
      clean({
        gateClean: false,
        upToDate: false,
        conflicts: true,
        openFindings: 1,
        readyForReview: false,
        files: { items: [file(".github/CODEOWNERS")], complete: false },
        labels: null,
        mainChecks: { state: "failed", failing: ["ci"] },
      }),
      "manual",
      { ownerApproval: true },
    );
    expect(v.verdict).toBe("wait");
    expect(v.reasons).toEqual([
      "gate_not_clean",
      "not_ready_for_review",
      "files_incomplete",
      "labels_unknown",
      "conflicts_with_default_branch",
      "open_review_findings",
      "main_red",
    ]);
  });

  it("GivenNoOwnerApproval_WhenACleanPrTouchesAKeptPath_ThenItStillWaitsForAndy", () => {
    const v = mergeVerdict(
      clean({ files: { items: [file(".github/CODEOWNERS")], complete: true } }),
      "all-clean",
      { ownerApproval: false },
    );
    expect(v).toMatchObject({ verdict: "wait", reasons: ["kept_path"] });
  });

  it("GivenARequiredCheckFailedOnMainsHead_WhenACleanPrIsJudged_ThenItWaitsWithMainRedNamingTheCheck", () => {
    const v = mergeVerdict(
      clean({ mainChecks: { state: "failed", failing: ["ci"] } }),
      "all-clean",
    );
    expect(v).toMatchObject({ verdict: "wait", reasons: ["main_red"], mainRedChecks: ["ci"] });
  });

  it("GivenMainRed_WhenAnUpToDatePrPassesEveryRedCheck_ThenItMergesAsAFix", () => {
    const v = mergeVerdict(
      clean({ mainChecks: { state: "failed", failing: ["ci"] }, headPassesMainRed: true }),
      "all-clean",
    );
    expect(v).toMatchObject({
      verdict: "merge",
      reasons: [],
      mainRedChecks: ["ci"],
      fixesMainRed: true,
    });
  });

  it.each<[string, Partial<MergeFacts>]>([
    ["behind main", { upToDate: false }],
    ["main's tip unknown", { upToDate: null }],
    ["a red check not passed on its head", { headPassesMainRed: false }],
    ["its head checks unknown", { headPassesMainRed: null }],
  ])("GivenMainRed_WhenThePrIs%s_ThenItStaysHeld", (_, over) => {
    const v = mergeVerdict(
      clean({ mainChecks: { state: "failed", failing: ["ci"] }, headPassesMainRed: true, ...over }),
      "all-clean",
    );
    expect(v.verdict).toBe("wait");
    expect(v.reasons).toContain("main_red");
    expect(v.fixesMainRed).toBe(false);
  });

  it("GivenMainRed_WhenAFixTouchesAKeptPath_ThenItStillWaitsForAndy", () => {
    const v = mergeVerdict(
      clean({
        files: { items: [file("packages/domain/src/merge-queue.ts")], complete: true },
        mainChecks: { state: "failed", failing: ["ci"] },
        headPassesMainRed: true,
      }),
      "all-clean",
    );
    expect(v).toMatchObject({ verdict: "wait", reasons: ["kept_path"], fixesMainRed: true });
  });

  it("GivenMainGreen_WhenACleanPrIsJudged_ThenItIsNotCalledAFix", () => {
    expect(mergeVerdict(clean({ headPassesMainRed: true }), "all-clean").fixesMainRed).toBe(false);
  });

  it("GivenMainsChecksStillRunning_WhenACleanPrIsJudged_ThenItMerges", () => {
    const v = mergeVerdict(clean({ mainChecks: { state: "running", failing: [] } }), "all-clean");
    expect(v).toMatchObject({ verdict: "merge", reasons: [], mainRedChecks: [] });
  });

  it("GivenMainsChecksUnread_WhenACleanPrIsJudged_ThenItWaitsNeverCountedGreen", () => {
    expect(mergeVerdict(clean({ mainChecks: null }), "all-clean")).toMatchObject({
      verdict: "wait",
      reasons: ["main_checks_unknown"],
    });
  });

  it.each<[MergeMode, "merge" | "wait"]>([
    ["all-clean", "merge"],
    ["low-risk", "merge"],
    ["manual", "wait"],
  ])("GivenACleanPlainPr_WhenTheModeIs %s_ThenIt %ss", (mode, verdict) => {
    expect(mergeVerdict(clean(), mode).verdict).toBe(verdict);
  });

  it("GivenNoModeSaved_WhenACleanPrIsJudged_ThenItWaits", () => {
    expect(mergeVerdict(clean(), null)).toMatchObject({
      verdict: "wait",
      reasons: ["mode_not_set"],
    });
  });

  it.each<MergeMode>(["all-clean", "low-risk"])(
    "GivenAKeptPath_WhenTheModeIs %s_ThenItWaits",
    (mode) => {
      const v = mergeVerdict(
        clean({ files: { items: [file(".github/workflows/ci.yml")], complete: true } }),
        mode,
      );
      expect(v.reasons).toContain("kept_path");
      expect(v.keptFiles).toEqual([".github/workflows/ci.yml"]);
    },
  );

  it.each<MergeMode>(["all-clean", "low-risk"])(
    "GivenANestedAgentRulesFile_WhenTheModeIs %s_ThenItWaits",
    (mode) => {
      // AI-1326: medi PRs changing only apps/api/CLAUDE.md merged without Andy.
      for (const path of ["apps/api/CLAUDE.md", "packages/contracts/AGENTS.md"]) {
        const v = mergeVerdict(clean({ files: { items: [file(path)], complete: true } }), mode);
        expect(v).toMatchObject({ verdict: "wait", keptFiles: [path] });
        expect(v.reasons).toContain("kept_path");
      }
    },
  );

  it.each<MergeMode | null>([...MergeModeChoice.options, null])(
    "GivenACleanInfraPr_WhenTheModeIs %s_ThenTheMergeIsLeftToAndy",
    (mode) => {
      // AI-1452: on Autopilot too, where the kept list is shortest.
      for (const path of ["infra/control-plane/main.tf", "infra/deploy.sh"]) {
        const files = { items: [file(path)], complete: true };
        const v = mergeVerdict(clean({ files, autopilot: true }), mode);
        expect(v).toMatchObject({ verdict: "wait", keptFiles: [path] });
        expect(v.reasons).toContain("kept_path");
      }
    },
  );

  describe("ADR-0659: the short kept list on Autopilot", () => {
    const only = (path: string, autopilot: boolean) =>
      mergeVerdict(
        clean({ files: { items: [file(path)], complete: true }, autopilot }),
        "all-clean",
      );

    it.each([
      "platform/procedures/build.md",
      "platform/baseline/files.mjs",
      "platform/baseline/manifest.json",
    ])("GivenAPrOnlyChanging %s_WhenOnAutopilot_ThenItMergesAndOffAutopilotItWaits", (path) => {
      expect(only(path, true)).toMatchObject({ verdict: "merge", keptFiles: [] });
      expect(only(path, false)).toMatchObject({ verdict: "wait", reasons: ["kept_path"] });
    });

    it.each([
      ".github/workflows/claude-executor.yml",
      "packages/domain/src/gate.ts",
      "platform/procedures/security-review.md",
      "infra/control-plane/main.tf",
    ])("GivenAPrChanging %s_WhenOnAutopilot_ThenItStillWaitsForAndy", (path) => {
      expect(only(path, true)).toMatchObject({ verdict: "wait", reasons: ["kept_path"] });
    });

    // AI-1434 (ADR-0745)
    it("GivenAClearedWorkflow_WhenOnAutopilot_ThenOnlyOtherKeptFilesHoldAndOffAutopilotItWaits", () => {
      const ci = ".github/workflows/ci.yml";
      const judged = (
        paths: string[],
        over: Partial<MergeFacts> = {},
        mode: MergeMode = "all-clean",
      ) =>
        mergeVerdict(
          clean({
            files: { items: paths.map((p) => file(p)), complete: true },
            clearedWorkflows: [ci],
            autopilot: true,
            ...over,
          }),
          mode,
        );
      expect(judged([ci])).toMatchObject({ verdict: "merge", keptFiles: [] });
      expect(judged([ci, ".github/CODEOWNERS"]).keptFiles).toEqual([".github/CODEOWNERS"]);
      expect(judged([ci], { autopilot: false })).toMatchObject({
        verdict: "wait",
        keptFiles: [ci],
      });
      expect(judged([ci], {}, "low-risk").reasons).toEqual(["high_risk_path"]);
    });

    it("GivenNoAutopilotFact_WhenJudged_ThenTheLongerListApplies", () => {
      const v = mergeVerdict(
        clean({ files: { items: [file("platform/procedures/fix.md")], complete: true } }),
        "all-clean",
      );
      expect(v.reasons).toEqual(["kept_path"]);
      expect(keptFiles([file("platform/procedures/fix.md")])).toEqual([
        "platform/procedures/fix.md",
      ]);
      expect(keptFiles([file("platform/procedures/fix.md")], true)).toEqual([]);
    });
  });

  it("GivenAHighRiskPathThatIsNotKept_WhenLowRisk_ThenItWaitsAndAllCleanMerges", () => {
    const facts = clean({
      files: { items: [file("packages/contracts/src/entities/index.ts")], complete: true },
    });
    expect(mergeVerdict(facts, "low-risk")).toMatchObject({
      verdict: "wait",
      reasons: ["high_risk_path"],
    });
    expect(mergeVerdict(facts, "all-clean").verdict).toBe("merge");
  });

  describe("ADR-0561: Dependabot npm class in low-risk mode", () => {
    const npm = {
      items: [file("package.json"), file("apps/web/package.json"), file("pnpm-lock.yaml")],
      complete: true,
    };

    it("GivenADependabotNpmClassPr_WhenLowRisk_ThenItsManifestsAndLockfileDontHoldIt", () => {
      const v = mergeVerdict(clean({ files: npm, npmClass: true }), "low-risk");
      expect(v).toMatchObject({ verdict: "merge", reasons: [], highRiskFiles: [] });
    });

    it("GivenTheSameFilesOnAnyOtherPr_WhenLowRisk_ThenTheyStillHoldIt", () => {
      for (const facts of [clean({ files: npm }), clean({ files: npm, npmClass: false })]) {
        expect(mergeVerdict(facts, "low-risk")).toMatchObject({
          verdict: "wait",
          reasons: ["high_risk_path"],
          highRiskFiles: ["package.json", "apps/web/package.json", "pnpm-lock.yaml"],
        });
      }
    });

    it("GivenADependabotNpmClassPrThatAlsoChangesNpmrc_WhenLowRisk_ThenNpmrcStillHoldsIt", () => {
      const files = { items: [...npm.items, file(".npmrc")], complete: true };
      expect(highRiskFiles(files.items, true)).toEqual([".npmrc"]);
      expect(mergeVerdict(clean({ files, npmClass: true }), "low-risk").reasons).toEqual([
        "high_risk_path",
      ]);
    });

    it("GivenADependabotPrOutsideTheNpmClass_WhenLowRisk_ThenItStillWaits", () => {
      const v = mergeVerdict(
        clean({ files: npm, npmClass: false, outsideBotClass: true }),
        "low-risk",
      );
      expect(v.reasons).toEqual(["high_risk_path", "bot_merge_class"]);
    });
  });

  it("GivenAFileRenamedOutOfAKeptPlace_WhenJudged_ThenTheOldNameStillCounts", () => {
    expect(keptFiles([file("tmp/ci.yml", ".github/workflows/ci.yml")])).toEqual([
      ".github/workflows/ci.yml",
    ]);
  });

  it("GivenEveryFactUnknownOrDirty_WhenJudged_ThenItWaitsWithEveryReason", () => {
    const v = mergeVerdict(
      clean({
        gateClean: false,
        files: { items: [], complete: false },
        labels: null,
        upToDate: null,
        openFindings: null,
        readyForReview: false,
      }),
      "all-clean",
    );
    expect(v.reasons).toEqual([
      "gate_not_clean",
      "not_ready_for_review",
      "files_incomplete",
      "labels_unknown",
      "review_findings_unknown",
    ]);
  });

  it("GivenAnAcceptedLabelAConflictAndAnOpenFinding_WhenJudged_ThenEachIsAReason", () => {
    const v = mergeVerdict(
      clean({ labels: ["review-accepted"], conflicts: true, openFindings: 2 }),
      "all-clean",
    );
    expect(v.reasons).toEqual([
      "accepted_label",
      "conflicts_with_default_branch",
      "open_review_findings",
    ]);
  });

  it("GivenTheRatchetAcceptedLabel_WhenJudged_ThenItWaitsForAndy (AI-823)", () => {
    const v = mergeVerdict(clean({ labels: ["ratchet-accepted"] }), "all-clean");
    expect(v.reasons).toEqual(["accepted_label"]);
  });

  it("GivenACleanPrBehindMain_WhenJudged_ThenItMergesWithoutASync", () => {
    // AI-607 (ADR-0222): being behind main is not a reason; neither is an unknown up-to-date read.
    expect(mergeVerdict(clean({ upToDate: false }), "all-clean").verdict).toBe("merge");
    expect(mergeVerdict(clean({ upToDate: null }), "all-clean").verdict).toBe("merge");
  });

  it("GivenConflictsNotYetComputed_WhenJudged_ThenItDoesNotWait", () => {
    expect(mergeVerdict(clean({ conflicts: null }), "all-clean").verdict).toBe("merge");
  });
});

describe("path lists", () => {
  it("GivenADocsOnlyAdr_WhenChecked_ThenItIsHighRiskButNotInATicketsCodePr", () => {
    expect(highRiskFiles([file("docs/architecture/adr/0200-x.md")])).toEqual([
      "docs/architecture/adr/0200-x.md",
    ]);
    expect(
      highRiskFiles([file("docs/architecture/adr/0200-x.md"), file("apps/web/src/a.ts")]),
    ).toEqual([]);
  });

  it("GivenSecurityDocsInAnyPr_WhenChecked_ThenHighRisk", () => {
    expect(highRiskFiles([file("docs/security/x.md"), file("apps/web/src/a.ts")])).toEqual([
      "docs/security/x.md",
    ]);
  });

  it("GivenTheMergeRuleItself_WhenChecked_ThenItIsKept", () => {
    expect(keptFiles([file("packages/domain/src/merge-paths.ts"), file("AGENTS.md")])).toHaveLength(
      2,
    );
  });

  it("GivenWhatJudgesOrMergesAPr_WhenChecked_ThenItIsKept", () => {
    // ADR-0224: judging and write-step procedures; the baseline's settings, lists and settings engine.
    const judging = [
      "platform/procedures/adversarial-review.md",
      "platform/procedures/adversarial-review.schema.json",
      "platform/procedures/security-review.md",
      "platform/procedures/threat-model.md",
      "platform/procedures/ship-pr.md",
      "platform/procedures/verify.md",
      "platform/procedures/build.md",
      "platform/procedures/fix.schema.json",
      "platform/procedures/sync.md",
      "platform/baseline/github/ruleset-main.json",
      "platform/baseline/baseline.mjs",
      "platform/baseline/files.mjs",
      "platform/baseline/github.mjs",
      "platform/baseline/onboard.mjs",
      "platform/baseline/manifest.json",
      "platform/baseline/parity.json",
    ];
    expect(keptFiles(judging.map((p) => file(p)))).toEqual(judging);
  });

  it("GivenProductProceduresAndBaselineEngineCode_WhenChecked_ThenNotKept", () => {
    // ADR-0224: read-only product prompts, the rest of the engine, its tests and catch-up.json.
    const released = [
      "platform/procedures/refine.md",
      "platform/procedures/ideate.md",
      "platform/procedures/plan-epic.schema.json",
      "platform/procedures/summarize.md",
      "platform/baseline/prettier.mjs",
      "platform/baseline/files.test.mjs",
      "platform/baseline/plan.mjs",
      "platform/baseline/github.test.mjs",
      "platform/baseline/catch-up.json",
      // ADR-0296: the merge rule's documents, the coordinator procedure, evals.
      "docs/architecture/adr/0124-merge-modes.md",
      "docs/runbooks/coordinating-sessions.md",
      "platform/procedures/coordinate.md",
      "platform/evals/cases/refine-ai-773.json",
    ];
    expect(keptFiles(released.map((p) => file(p)))).toEqual([]);
  });
});

describe("openFindingsOn", () => {
  const f = (over: Partial<ReviewFinding>) =>
    ({
      repo: "a/b",
      pullNumber: 7,
      headSha: "abc1234",
      severity: "should-fix",
      ...over,
    }) as ReviewFinding;

  it("GivenFindingsOnSeveralHeads_WhenCounted_ThenOnlyThisHeadsOpenOnesCount", () => {
    const n = openFindingsOn(
      [
        f({}),
        f({ severity: "question" }),
        f({ headSha: "old1234" }),
        f({ pullNumber: 8 }),
        f({ repo: "c/d" }),
        f({ severity: "high" }),
      ],
      { repo: "a/b", number: 7, headSha: "abc1234" },
    );
    expect(n).toBe(2);
  });

  // AI-982 (ADR-0481): findings the platform moved to follow-up tickets on this head.
  it("GivenADeferredHead_WhenCounted_ThenOnlyAdversarialShouldFixFindingsDropOut", () => {
    const pr = { repo: "a/b", number: 7, headSha: "abc1234" };
    const findings = [
      f({ reviewer: "adversarial" }),
      f({ reviewer: "adversarial", severity: "blocker" }),
      f({ reviewer: "security", severity: "high" }),
    ];
    expect(openFindingsOn(findings, pr)).toBe(3);
    expect(openFindingsOn(findings, pr, true)).toBe(2);
  });

  // AI-684 (ADR-0562): findings on platform files this PR didn't change are project AI's.
  it("GivenPlatformFindings_WhenCounted_ThenTheyNeverCount", () => {
    const pr = { repo: "a/b", number: 7, headSha: "abc1234" };
    const findings = [f({ severity: "blocker", platform: true }), f({ platform: false }), f({})];
    expect(openFindingsOn(findings, pr)).toBe(2);
  });
});
