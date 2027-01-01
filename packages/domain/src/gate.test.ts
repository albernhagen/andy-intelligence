import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type HeadCheck, Project } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  TOOLING_GLOBS,
  assessChecks,
  codeownersGlobs,
  decideGate,
  outsideDocs,
  protectedFiles,
  type GateFacts,
  withoutAutopilotKept,
} from "./gate";
import { KEPT_UNLESS_AUTOPILOT_PATHS } from "./merge-paths";
import { revertedPullRequest } from "./gate-service";

const file = (path: string, previousPath: string | null = null) => ({ path, previousPath });
const check = (name: string, conclusion: "success" | "failure" | "neutral" = "success") => ({
  name,
  status: "completed" as const,
  conclusion,
  sourceId: "15368",
});
const required = ["check", "adversarial-review", "security-review"].map((name) => ({
  name,
  sourceId: "15368",
}));

const facts = (over: Partial<GateFacts> = {}): GateFacts => ({
  verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
  draft: false,
  intoDefaultBranch: true,
  files: { items: [file("apps/web/src/pages/BoardPage.tsx")], complete: true },
  codeowners: [],
  required,
  checks: { items: required.map((r) => check(r.name)), complete: true },
  ...over,
});

describe("protected paths", () => {
  it.each([
    ".github/workflows/ci.yml",
    "template/.github/CODEOWNERS",
    "CODEOWNERS",
    "platform/executor/run.sh",
    "scripts/executor-publish.mjs",
    "infra/live/main.tf",
    "apps/api/infra/main.tf",
    "template/infra/cloud-run/main.tf",
    "apps/api/src/auth.ts",
    "apps/api/src/mcp/oauth.ts",
    "apps/web/src/OAuthConsent.tsx",
    "packages/domain/src/gate.ts",
    "package.json",
    "apps/web/package.json",
    "pnpm-lock.yaml",
    "apps/web/vite.config.ts",
    ".GITHUB/workflows/ci.yml",
    ".claude/settings.json",
    ".vscode/tasks.json",
    ".devcontainer/devcontainer.json",
    "docs/BUILD-PROMPT.md",
    "docs/security/threat-model.md",
    "docs/architecture/adr/0001-x.md",
    "context-budget.json",
    "packages/github/src/code-host.ts",
    "packages/contracts/src/ports/index.ts",
    "packages/domain/src/build-dispatch.ts",
    "apps/api/src/app.ts",
    "apps/api/src/oauth/token.ts",
    "apps/api/src/authz.ts",
    "src/permission/check.ts",
    "db/migration/001.ts",
    "db/schema.sql",
  ])("GivenPath_%s_WhenMatched_ThenItIsProtected", (path) => {
    expect(protectedFiles([file(path)], [])).toEqual([path]);
  });

  it("GivenAnOrdinaryPath_WhenMatched_ThenItIsNotProtected", () => {
    expect(protectedFiles([file("apps/web/src/pages/BoardPage.tsx")], [])).toEqual([]);
    expect(protectedFiles([file("docs/author-notes.md")], [])).toEqual([]);
  });

  it("GivenARenameOutOfAProtectedDirectory_WhenMatched_ThenTheOldNameCounts", () => {
    expect(protectedFiles([file("docs/notes.md", "infra/live/main.tf")], [])).toEqual([
      "infra/live/main.tf",
    ]);
  });

  it("GivenARenameIntoAProtectedDirectory_WhenMatched_ThenTheNewNameCounts", () => {
    expect(protectedFiles([file("infra/x.tf", "docs/x.tf")], [])).toEqual(["infra/x.tf"]);
  });

  it.each([
    ".github/workflows/ci.yml",
    "platform/executor/profile.json",
    "platform/procedures/adversarial-review.md",
    "platform/procedures/security-review.schema.json",
    "platform/procedures/threat-model.md",
    "platform/baseline/manifest.json",
    "platform/baseline/plan.mjs",
    "platform/baseline/github/ruleset-main.json",
    "scripts/executor-publish.mjs",
    "scripts/executor-sandbox.mjs",
    "scripts/executor-procedure.mjs",
    "scripts/executor-report.mjs",
    "scripts/review-carry.mjs",
    "scripts/cloud-run-deploy.mjs",
    "scripts/review-merge-choice.mjs",
    "scripts/executor-judge.mjs",
    "scripts/coverage-report.mjs",
    "scripts/agent-review-testlib.mjs",
    "packages/domain/src/projects.ts",
    "packages/domain/src/merge-queue.ts",
    "packages/domain/src/gate-service.ts",
    "apps/api/src/github/token.ts",
    "apps/api/src/mcp/endpoint.ts",
    "apps/api/src/mcp/tokens.ts",
    "apps/api/src/mcp/tools-merge.ts",
    "apps/api/src/mcp/tools-settings.ts",
    "apps/api/src/mcp/settings-catalog.ts",
    "packages/contracts/src/entities/executor.ts",
    "packages/domain/src/merge-verdict.ts",
    "packages/domain/src/dispatch-caps.ts",
    "packages/github/src/code-host.ts",
    "apps/api/src/authz.ts",
    "AGENTS.md",
    ".npmrc",
    "apps/web/.pnpmfile.cjs",
    "package.json",
    "apps/web/package.json",
    "pnpm-workspace.yaml",
    "vitest.config.ts",
    "apps/web/vitest.config.ts",
    "lefthook.yml",
    ".gitattributes",
    // ADR-0329: the test exemption lifts only the scripts and baseline-engine globs.
    "scripts/review-gate.test.mjs",
    "scripts/agent-review-finish.test.mjs",
    "scripts/security-review-coverage.test.mjs",
    "scripts/lib/review-gate.test.mjs",
    "scripts/x/.github/y.test.js",
    "scripts/x/AGENTS.md",
    // AI-1070: who can reach the API and which projects a caller may read.
    "apps/api/src/public-routes.ts",
    "apps/api/src/project-access.ts",
    "apps/api/src/watchdog.ts",
    "apps/api/src/watchdog-follow-ups.ts",
  ])("GivenACorePath_%s_WhenOnAutopilot_ThenItIsStillProtected", (path) => {
    expect(protectedFiles([file(path)], [], true)).toEqual([path]);
  });

  it.each([
    "platform/evals/cases/x.json",
    "docs/architecture/adr/0001-x.md",
    "docs/security/risks/R-AI-1.md",
    "packages/contracts/src/ports/index.ts",
    "apps/api/src/app.ts",
    "apps/api/src/mcp/tools-board.ts",
    "apps/api/src/github/setup.ts",
    "packages/domain/src/build-dispatch.ts",
    "packages/domain/src/permissions.ts",
    // ADR-0329: not files that judge or merge a PR.
    "platform/procedures/refine.md",
    "platform/procedures/build.md",
    "platform/baseline/catch-up.json",
    "apps/api/src/github/webhooks.ts",
    "apps/api/src/github/connection.ts",
    "apps/api/src/mcp/tools-autopilot.ts",
    "context-budget.json",
    "pnpm-lock.yaml",
    "eslint.config.js",
    "Dockerfile",
    "template/docker/Dockerfile",
    "scripts/glossary.test.mjs",
    "scripts/evals/config.test.mjs",
    "platform/baseline/plan.test.mjs",
    // AI-1070: security headers, watchdog retry rules, public route modules.
    "apps/api/src/security-headers.ts",
    "packages/domain/src/watchdog.ts",
    "packages/domain/src/runs/runner-wait.ts",
    "packages/domain/src/runs/watchdog.ts",
    "apps/api/src/deployments.ts",
    "apps/api/src/model-refresh.ts",
    "apps/api/src/notify.ts",
    "apps/api/src/preview-reports.ts",
    "apps/api/src/repeated-problems.ts",
    "apps/api/src/review-findings.ts",
    "apps/api/src/runs.ts",
  ])("GivenAPath_%s_WhenOnAutopilot_ThenItIsNotProtectedButIsOffAutopilot", (path) => {
    expect(protectedFiles([file(path)], [], true)).toEqual([]);
    expect(protectedFiles([file(path)], [])).toEqual([path]);
  });

  it("GivenAKeptPathFromCodeowners_WhenOnAutopilot_ThenItIsStillProtected", () => {
    const globs = codeownersGlobs("/platform/procedures/fix* @a\n");
    expect(protectedFiles([file("platform/procedures/fix.md")], globs, true)).toHaveLength(1);
  });

  it("GivenAScriptTestKeptByCodeowners_WhenOnAutopilot_ThenTheExemptionDoesNotLiftIt", () => {
    const globs = codeownersGlobs("/scripts/review-gate.test.mjs @a\n");
    const path = "scripts/review-gate.test.mjs";
    expect(protectedFiles([file(path)], globs, true)).toEqual([path]);
  });

  it("GivenAScriptRenamedToATestName_WhenOnAutopilot_ThenTheOldNameStillCounts", () => {
    const moved = file("scripts/executor-publish.test.mjs", "scripts/executor-publish.mjs");
    expect(protectedFiles([moved], [], true)).toEqual(["scripts/executor-publish.mjs"]);
  });

  it("GivenThePublishScript_WhenItsToolingGlobsAreCompared_ThenTheGateHasTheSameList", async () => {
    const path = new URL("../../../scripts/executor-publish.mjs", import.meta.url).href;
    const script = (await import(/* @vite-ignore */ path)) as { TOOLING_GLOBS: string[] };
    expect(TOOLING_GLOBS).toEqual(script.TOOLING_GLOBS);
  });
});

describe("code scanning rule (AI-1124)", () => {
  const scan = [...required, { name: "CodeQL", sourceId: null, codeScanning: true }];
  const run = (over: Partial<HeadCheck>): HeadCheck => ({
    name: "CodeQL",
    status: "completed",
    conclusion: "success",
    sourceId: "57789",
    ...over,
  });
  const judge = (extra: HeadCheck[], rules = scan) =>
    assessChecks(rules, {
      items: [...required.map((r) => check(r.name)), ...extra],
      complete: true,
    });

  it("GivenTheToolsRunFailedOnTheHead_WhenJudged_ThenChecksFailed", () => {
    const out = judge([run({ conclusion: "failure" })]);
    expect(out.reasons).toEqual(["checks_failed"]);
    expect(out.ciFailed).toBe(true);
    expect(
      decideGate(
        facts({
          required: scan,
          checks: {
            items: [...required.map((r) => check(r.name)), run({ conclusion: "failure" })],
            complete: true,
          },
        }),
      ).wouldAutoMerge,
    ).toBe(false);
  });

  it("GivenTheToolsRunStillGoing_WhenJudged_ThenPending", () => {
    expect(judge([run({ status: "in_progress", conclusion: null })]).reasons).toEqual([
      "checks_pending",
    ]);
  });

  it("GivenTheToolsRunPassed_WhenJudged_ThenNotCountedAsFailed", () => {
    expect(judge([run({})]).reasons).toEqual([]);
  });

  it("GivenNoRunOfTheTool_WhenJudged_ThenItHoldsNothingAndIsNeverMissing", () => {
    const out = assessChecks(
      scan,
      {
        items: required.map((r) => ({ ...check(r.name), completedAt: "2026-12-22T00:00:00Z" })),
        complete: true,
      },
      new Date("2026-12-23T00:00:00Z"),
    );
    expect(out.reasons).toEqual([]);
    expect(out.missingChecks).toEqual([]);
  });

  it("GivenNoCodeScanningRule_WhenAFailedCodeqlRunIsOnTheHead_ThenItIsIgnoredAsToday", () => {
    expect(judge([run({ conclusion: "failure" })], required).reasons).toEqual([]);
  });
});

describe("public route modules (AI-1070)", () => {
  it("GivenEveryPublicRouteModule_WhenOffAutopilot_ThenEachIsProtected", () => {
    const index = readFileSync(
      fileURLToPath(new URL("../../../apps/api/src/public-routes.ts", import.meta.url)),
      "utf8",
    );
    const modules = [...index.matchAll(/from "\.\/([\w/-]+)"/g)].map(
      (m) => `apps/api/src/${m[1]}.ts`,
    );
    expect(modules.length).toBeGreaterThan(5);
    for (const path of modules) expect(protectedFiles([file(path)], [])).toEqual([path]);
  });

  it.each([
    "apps/api/src/notify-digest.ts",
    "apps/api/src/runs.test.ts",
    "apps/api/src/security-headers.test.ts",
  ])("GivenANeighbour_%s_WhenOffAutopilot_ThenItIsNotProtected", (path) => {
    expect(protectedFiles([file(path)], [])).toEqual([]);
  });
});

describe("Project.autoMerge", () => {
  it("GivenAProjectDocumentOlderThanTheField_WhenRead_ThenItIsNone", () => {
    const stored = {
      id: "ai",
      name: "AI",
      repos: [],
      key: "AI",
      gcpDevProjectId: null,
      gcpProdProjectId: null,
      autonomy: "gated",
      monthlyBudgetUsd: null,
      enabled: true,
    };
    expect(Project.parse(stored).autoMerge).toBe("none");
  });

  it("GivenAProjectStoredBeforeAutopilot_WhenRead_ThenTheGateGetsTheShortList", () => {
    // ADR-0296 with ADR-0247: Autopilot defaults on, so such a project's agent PRs get the core list only.
    const stored = {
      id: "ai",
      name: "AI",
      repos: [],
      key: "AI",
      gcpDevProjectId: null,
      gcpProdProjectId: null,
      autonomy: "gated",
      monthlyBudgetUsd: null,
      enabled: true,
    };
    expect(Project.parse(stored).autopilot).toBe(true);
  });
});

describe("codeownersGlobs", () => {
  it("GivenTheCatchAll_WhenParsed_ThenItProtectsNothing", () => {
    expect(codeownersGlobs("# comment\n\n* @albernhagen\n")).toEqual([]);
  });

  it("GivenListedPaths_WhenMatched_ThenTheyAreProtected", () => {
    const globs = codeownersGlobs("* @a\n/billing/ @a\nsrc/core @a\n*.sql @a\nsecrets @a\n");
    const hit = (p: string) => protectedFiles([file(p)], globs).length > 0;
    expect(hit("billing/invoice.ts")).toBe(true);
    expect(hit("src/core/a.ts")).toBe(true);
    expect(hit("db/schema.sql")).toBe(true);
    expect(hit("apps/secrets/key.ts")).toBe(true);
    expect(hit("apps/web/billing.ts")).toBe(false);
  });
});

describe("ADR-0659: CODEOWNERS lines kept only off Autopilot", () => {
  const owners = codeownersGlobs(
    readFileSync(fileURLToPath(new URL("../../../.github/CODEOWNERS", import.meta.url)), "utf8"),
  );
  const held = (path: string, autopilot: boolean) =>
    decideGate(
      facts({ files: { items: [file(path)], complete: true }, codeowners: owners, autopilot }),
    ).reasons.includes("protected_path");

  it("GivenTheRealCodeowners_WhenFiltered_ThenEveryAutopilotOnlyLineIsDropped", () => {
    const left = withoutAutopilotKept(owners);
    for (const p of KEPT_UNLESS_AUTOPILOT_PATHS) {
      expect(left).not.toContain(p);
      expect(left).not.toContain(`${p}/**`);
    }
    expect(left.length).toBeGreaterThan(0);
  });

  it.each([
    "platform/procedures/build.md",
    "platform/procedures/verify.md",
    "platform/procedures/sync.md",
  ])("GivenAutopilot_When%sChanges_ThenOnlyOffAutopilotIsItHeld", (path) => {
    expect(held(path, true)).toBe(false);
    expect(held(path, false)).toBe(true);
  });

  it.each([
    ".github/workflows/ci.yml",
    "packages/domain/src/gate.ts",
    "platform/procedures/security-review.md",
    "infra/control-plane/main.tf",
    "AGENTS.md",
    // The gate's own core still holds the baseline engine (ADR-0329): only the merge rule frees it.
    "platform/baseline/manifest.json",
  ])("GivenAutopilot_When%sChanges_ThenItIsStillHeld", (path) => {
    expect(held(path, true)).toBe(true);
  });
});

describe("decideGate", () => {
  it("GivenAutopilot_WhenAnMcpToolChanges_ThenTheGateDoesNotHoldIt", () => {
    const files = { items: [file("apps/api/src/mcp/tools-board.ts")], complete: true };
    expect(decideGate(facts({ files, autopilot: true })).reasons).not.toContain("protected_path");
    expect(decideGate(facts({ files })).reasons).toContain("protected_path");
  });

  it("GivenASyncQueuedOrRunningForThePr_WhenDecided_ThenNoAutoMergeAndNoFlag", () => {
    expect(decideGate(facts({ syncPending: true }))).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["sync_pending"],
      flag: false,
    });
  });

  it("GivenAllPassing_WhenDecided_ThenItWouldMerge", () => {
    expect(decideGate(facts())).toMatchObject({ wouldAutoMerge: true, reasons: [], flag: false });
  });

  it("GivenNoVerification_WhenDecided_ThenVetoedAndFlagged", () => {
    expect(decideGate(facts({ verification: [] }))).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["no_verification_output"],
      flag: true,
    });
  });

  it("GivenABlankCheckOutput_WhenDecided_ThenVetoed", () => {
    const verification = [{ command: "pnpm test", passed: true, output: "  \n" }];
    expect(decideGate(facts({ verification })).reasons).toEqual(["no_verification_output"]);
  });

  // AI-1479: `go vet`, `gofmt -l` and the like print nothing when they pass.
  const silentPass = { command: "go vet ./...", passed: true, output: "" };
  const loudPass = { command: "go test ./...", passed: true, output: "ok" };

  it("GivenASilentPassingCheckBesideOneWithOutput_WhenDecided_ThenNoVeto", () => {
    expect(decideGate(facts({ verification: [silentPass, loudPass] }))).toMatchObject({
      wouldAutoMerge: true,
      reasons: [],
      flag: false,
    });
  });

  it("GivenOnlySilentChecks_WhenDecided_ThenVetoed", () => {
    const verification = [silentPass, { ...silentPass, command: "gofmt -l ." }];
    expect(decideGate(facts({ verification })).reasons).toEqual(["no_verification_output"]);
  });

  it("GivenASilentFailedCheckBesideOneWithOutput_WhenDecided_ThenVetoed", () => {
    const verification = [{ ...silentPass, passed: false, output: " \n" }, loudPass];
    expect(decideGate(facts({ verification })).reasons).toEqual(["no_verification_output"]);
  });

  it("GivenAProtectedPath_WhenDecided_ThenVetoedFlaggedAndListed", () => {
    const decision = decideGate(facts({ files: { items: [file("infra/a.tf")], complete: true } }));
    expect(decision).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["protected_path"],
      protectedFiles: ["infra/a.tf"],
      flag: true,
    });
  });

  it("GivenAManagedRepoWithNoInfraLineInCodeowners_WhenACleanInfraPrIsDecided_ThenItIsHeldForAndy", () => {
    // AI-1452: the gate's own list holds infra/, on Autopilot too.
    const decision = decideGate(
      facts({
        files: { items: [file("infra/main.tf")], complete: true },
        codeowners: codeownersGlobs("/billing/ @owner\n"),
        autopilot: true,
      }),
    );
    expect(decision).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["protected_path"],
      protectedFiles: ["infra/main.tf"],
      flag: true,
    });
  });

  it("GivenAnIncompleteFileList_WhenDecided_ThenVetoedNotAssumedClean", () => {
    expect(decideGate(facts({ files: { items: [], complete: false } }))).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["files_incomplete"],
      flag: true,
    });
  });

  it("GivenNoRequiredChecks_WhenDecided_ThenVetoed", () => {
    expect(decideGate(facts({ required: [] })).reasons).toContain("no_required_checks");
  });

  it("GivenARequiredCheckMissing_WhenDecided_ThenPending", () => {
    const checks = {
      items: [check("adversarial-review"), check("security-review")],
      complete: true,
    };
    expect(decideGate(facts({ checks })).reasons).toEqual(["checks_pending"]);
  });

  // AI-1090: PR 900's release-note failed twice, then passed on the same head.
  const run = (name: string, id: number | null, over: Partial<HeadCheck> = {}): HeadCheck => ({
    ...check(name, over.conclusion === undefined ? "success" : (over.conclusion as "failure")),
    id,
    ...over,
  });
  const reviews = [check("adversarial-review"), check("security-review")];

  it("GivenAnOlderFailedRunAndANewerPass_WhenDecided_ThenTheCheckPasses", () => {
    const items = [run("check", 7, { conclusion: "failure" }), run("check", 9), ...reviews];
    expect(decideGate(facts({ checks: { items, complete: true } })).reasons).toEqual([]);
  });

  it("GivenANewerFailedRunAfterAPass_WhenDecided_ThenFailed", () => {
    const items = [run("check", 9, { conclusion: "failure" }), run("check", 7), ...reviews];
    expect(decideGate(facts({ checks: { items, complete: true } })).reasons).toEqual([
      "checks_failed",
    ]);
  });

  it("GivenTheNewestRunStillRunning_WhenDecided_ThenPending", () => {
    const items = [
      run("check", 7),
      run("check", 9, { status: "in_progress", conclusion: null }),
      ...reviews,
    ];
    expect(decideGate(facts({ checks: { items, complete: true } })).reasons).toEqual([
      "checks_pending",
    ]);
  });

  it("GivenARunWithoutAnId_WhenDecided_ThenEveryRunStillCounts", () => {
    const items = [run("check", null, { conclusion: "failure" }), run("check", 9), ...reviews];
    expect(decideGate(facts({ checks: { items, complete: true } })).reasons).toEqual([
      "checks_failed",
    ]);
  });

  it("GivenAnotherReporterPassesLater_WhenDecided_ThenTheFailureStillCounts", () => {
    const items = [
      run("check", 7, { conclusion: "failure" }),
      { ...run("check", 9), sourceId: "999" },
      ...reviews,
    ];
    const unpinned = required.map((r) => (r.name === "check" ? { ...r, sourceId: null } : r));
    expect(
      decideGate(facts({ required: unpinned, checks: { items, complete: true } })).reasons,
    ).toEqual(["checks_failed"]);
  });

  it("GivenAReviewFailedOnceThenPassed_WhenDecided_ThenStillFailed", () => {
    const items = [
      check("check"),
      run("adversarial-review", 7, { conclusion: "failure" }),
      run("adversarial-review", 9),
      check("security-review"),
    ];
    expect(decideGate(facts({ checks: { items, complete: true } })).reasons).toEqual([
      "checks_failed",
    ]);
  });

  // AI-1235: PR 1152's adversarial review failed, its findings moved to AI-1234, then it passed.
  describe("after the review's findings moved to follow-up tickets", () => {
    const at = "2026-12-24T21:26:56.000Z";
    const before = "2026-12-24T21:23:00.000Z";
    const after = "2026-12-24T21:27:30.000Z";
    const deferral = { headSha: "head1", at, tickets: ["AI-1234"] };
    const adversarial = (completedAt: string | null, conclusion: "success" | "failure") =>
      run("adversarial-review", null, { completedAt, conclusion });
    const judge = (items: HeadCheck[], over: Partial<GateFacts> = {}) =>
      decideGate(facts({ checks: { items, complete: true }, deferral, headSha: "head1", ...over }));
    const failedThenPassed = [
      check("check"),
      adversarial(before, "failure"),
      adversarial(after, "success"),
      check("security-review"),
    ];

    it("GivenAFailedRunBeforeTheMoveAndAPassAfter_WhenDecided_ThenTheReviewPasses", () => {
      const decision = judge(failedThenPassed);
      expect(decision.reasons).toEqual([]);
      expect(decision.failedReviews).toEqual([]);
    });

    it("GivenNoDeferral_WhenAReviewFailedThenPassedOnTheSameHead_ThenStillFailed", () => {
      const decision = judge(failedThenPassed, { deferral: null });
      expect(decision.reasons).toEqual(["checks_failed"]);
      expect(decision.failedReviews).toEqual(["adversarial-review"]);
    });

    it("GivenADeferralForAnOlderHead_WhenDecided_ThenEveryRunStillCounts", () => {
      expect(judge(failedThenPassed, { headSha: "head2" }).reasons).toEqual(["checks_failed"]);
    });

    it("GivenADeferralThatFiledNoTicket_WhenDecided_ThenEveryRunStillCounts", () => {
      const empty = { ...deferral, tickets: [] };
      expect(judge(failedThenPassed, { deferral: empty }).reasons).toEqual(["checks_failed"]);
    });

    it("GivenADeferralWithAnUnreadableTime_WhenDecided_ThenEveryRunStillCounts", () => {
      const bad = { ...deferral, at: "soon" };
      expect(judge(failedThenPassed, { deferral: bad }).reasons).toEqual(["checks_failed"]);
    });

    it("GivenARunThatFailedAfterTheMove_WhenDecided_ThenStillFailed", () => {
      const items = [
        check("check"),
        adversarial(after, "success"),
        adversarial("2026-12-24T21:40:00.000Z", "failure"),
        check("security-review"),
      ];
      expect(judge(items).failedReviews).toEqual(["adversarial-review"]);
    });

    it("GivenAFailedRunWithNoCompletionTime_WhenDecided_ThenItStillCounts", () => {
      const items = [
        check("check"),
        adversarial(null, "failure"),
        adversarial(after, "success"),
        check("security-review"),
      ];
      expect(judge(items).reasons).toEqual(["checks_failed"]);
    });

    it("GivenNoRunSinceTheMove_WhenDecided_ThenTheReviewIsPending", () => {
      const items = [check("check"), adversarial(before, "failure"), check("security-review")];
      expect(judge(items).reasons).toEqual(["checks_pending"]);
    });

    it("GivenTheSecurityReviewFailedThenPassed_WhenDecided_ThenStillFailed", () => {
      const items = [
        check("check"),
        adversarial(after, "success"),
        run("security-review", null, { completedAt: before, conclusion: "failure" }),
        run("security-review", null, { completedAt: after }),
      ];
      expect(judge(items).failedReviews).toEqual(["security-review"]);
    });
  });

  // AI-1436: a label the review's job ignores still starts its workflow, which records a skipped run.
  describe("a skipped run of a review check", () => {
    const skipped = (name: string, over: Partial<HeadCheck> = {}): HeadCheck => ({
      ...check(name),
      conclusion: "skipped",
      ...over,
    });
    const judge = (items: HeadCheck[], over: Partial<GateFacts> = {}) =>
      decideGate(facts({ checks: { items, complete: true }, ...over }));
    const others = (name: string) => [
      check("check"),
      ...["adversarial-review", "security-review"].filter((n) => n !== name).map((n) => check(n)),
    ];

    it.each(["adversarial-review", "security-review"])(
      "GivenAPassedAndASkippedRun_%s_WhenDecided_ThenTheReviewPasses",
      (name) => {
        const decision = judge([...others(name), check(name), skipped(name)]);
        expect(decision.reasons).toEqual([]);
        expect(decision.failedReviews).toEqual([]);
      },
    );

    it.each(["adversarial-review", "security-review"])(
      "GivenOnlySkippedRuns_%s_WhenDecided_ThenTheReviewHasNotPassed",
      (name) => {
        const decision = judge([...others(name), skipped(name), skipped(name)]);
        expect(decision.reasons).toEqual(["checks_failed"]);
        expect(decision.failedReviews).toEqual([]);
      },
    );

    it.each(["failure", "neutral", "cancelled"] as const)(
      "GivenARunThatEnded_%s_AndALaterSkippedRun_WhenDecided_ThenTheReviewStillFails",
      (conclusion) => {
        const name = "security-review";
        const ran = { ...check(name), conclusion };
        const decision = judge([...others(name), ran, skipped(name)]);
        expect(decision.reasons).toEqual(["checks_failed"]);
        expect(decision.failedReviews).toEqual(conclusion === "failure" ? [name] : []);
      },
    );

    it("GivenAnUnfinishedRunAndASkippedRun_WhenDecided_ThenTheReviewIsPending", () => {
      const name = "security-review";
      const running: HeadCheck = { ...check(name), status: "in_progress", conclusion: null };
      expect(judge([...others(name), running, skipped(name)]).reasons).toEqual(["checks_pending"]);
    });

    it("GivenAPassFromAnotherReporterAndATrustedSkippedRun_WhenDecided_ThenNotPassed", () => {
      const name = "security-review";
      const other = { ...check(name), sourceId: "999" };
      expect(judge([...others(name), other, skipped(name)]).reasons).toEqual(["checks_failed"]);
    });

    it("GivenTheRunsOfMediPr628_WhenItsFindingsMovedToTickets_ThenNoChecksFailed", () => {
      // The security review's times are the PR's; the ticket gives none for the adversarial review.
      const at = "2026-12-30T18:25:25Z";
      const items = [
        check("check"),
        { ...check("adversarial-review", "failure"), completedAt: "2026-12-30T18:20:00Z" },
        { ...check("adversarial-review"), completedAt: "2026-12-30T18:28:00Z" },
        { ...check("security-review"), completedAt: "2026-12-30T18:23:57Z" },
        skipped("security-review", { completedAt: "2026-12-30T18:25:32Z" }),
      ];
      const deferral = { headSha: "0e24aca2e109", at, tickets: ["MEDI-356"] };
      const decision = judge(items, { deferral, headSha: deferral.headSha });
      expect(decision.reasons).toEqual([]);
      expect(decision.failedReviews).toEqual([]);
    });

    it("GivenOnlyASkippedRunSinceTheMove_WhenDecided_ThenTheReviewIsPending", () => {
      const at = "2026-12-30T18:25:25Z";
      const items = [
        ...others("adversarial-review"),
        { ...check("adversarial-review", "failure"), completedAt: "2026-12-30T18:20:00Z" },
        skipped("adversarial-review", { completedAt: "2026-12-30T18:25:32Z" }),
      ];
      const deferral = { headSha: "head1", at, tickets: ["AI-1234"] };
      expect(judge(items, { deferral, headSha: "head1" }).reasons).toEqual(["checks_pending"]);
    });
  });

  it("GivenAFailingRequiredCheck_WhenDecided_ThenFailedAndCiFailedSet", () => {
    const checks = {
      items: [check("check", "failure"), check("adversarial-review"), check("security-review")],
      complete: true,
    };
    expect(decideGate(facts({ checks }))).toMatchObject({
      reasons: ["checks_failed"],
      ciFailed: true,
      flag: false,
    });
  });

  it("GivenAReviewBlocker_WhenDecided_ThenItCountsAsAReviewFailureNotCi", () => {
    const checks = {
      items: [check("check"), check("adversarial-review", "failure"), check("security-review")],
      complete: true,
    };
    expect(decideGate(facts({ checks }))).toMatchObject({
      reasons: ["checks_failed"],
      ciFailed: false,
      failedReviews: ["adversarial-review"],
    });
  });

  it("GivenAReviewAgentThatErroredNeutral_WhenDecided_ThenNotAPassButNotABlocker", () => {
    const checks = {
      items: [check("check"), check("adversarial-review", "neutral"), check("security-review")],
      complete: true,
    };
    expect(decideGate(facts({ checks }))).toMatchObject({
      reasons: ["checks_failed"],
      failedReviews: [],
    });
  });

  it("GivenARequiredCheckFromAnotherReporter_WhenDecided_ThenItDoesNotCount", () => {
    const checks = {
      items: [
        { ...check("check"), sourceId: "999" },
        check("adversarial-review"),
        check("security-review"),
      ],
      complete: true,
    };
    expect(decideGate(facts({ checks })).reasons).toEqual(["checks_pending"]);
  });

  it("GivenAReviewCheckFromAnotherReporter_WhenTheRulesOmitIt_ThenItDoesNotCount", () => {
    const rules = [{ name: "check", sourceId: "15368" }];
    const fake = { ...check("security-review"), sourceId: "999" };
    const checks = { items: [check("check"), check("adversarial-review"), fake], complete: true };
    expect(decideGate(facts({ required: rules, checks })).reasons).toEqual(["checks_pending"]);
  });

  describe("reviews and CI from different sources (AI-1520)", () => {
    const APP = "42";
    const rules = required.map((r) => (r.name === "check" ? r : { ...r, sourceId: APP }));
    const fromApp = (name: string, over: Partial<HeadCheck> = {}): HeadCheck => ({
      ...check(name),
      sourceId: APP,
      ...over,
    });
    const judge = (items: HeadCheck[], listed = rules) =>
      decideGate(facts({ required: listed, checks: { items, complete: true } }));
    const reviews = [fromApp("adversarial-review"), fromApp("security-review")];

    it("GivenEachCheckFromItsOwnSource_WhenDecided_ThenClean", () => {
      for (const listed of [rules, [...rules].reverse()]) {
        expect(judge([check("check"), ...reviews], listed).reasons).toEqual([]);
      }
    });

    it("GivenTheRightNamesFromTheOtherSource_WhenDecided_ThenTheyDontCount", () => {
      const own = [check("adversarial-review"), check("security-review")];
      expect(judge([check("check"), ...own]).reasons).toEqual(["checks_pending"]);
      expect(judge([fromApp("check"), ...reviews]).reasons).toEqual(["checks_pending"]);
      // The other source's failure is no finding either.
      const failed = check("security-review", "failure");
      expect(judge([check("check"), ...reviews, failed]).failedReviews).toEqual([]);
    });

    it("GivenRulesThatOmitOneReview_WhenDecided_ThenItMustComeFromCisSource", () => {
      const listed = rules.filter((r) => r.name !== "security-review").reverse();
      const adversarial = fromApp("adversarial-review");
      const judged = (security: HeadCheck) =>
        judge([check("check"), adversarial, security], listed).reasons;
      expect(judged(check("security-review"))).toEqual([]);
      expect(judged(fromApp("security-review"))).toEqual(["checks_pending"]);
    });

    it("GivenAPassForBeingADraft_WhenThePrIsReady_ThenTheReviewIsPending", () => {
      const draft = fromApp("security-review", { reason: "draft" });
      const items = [check("check"), fromApp("adversarial-review"), draft];
      expect(judge(items).reasons).toEqual(["checks_pending"]);
    });
  });

  it("GivenNoReporterInTheRules_WhenDecided_ThenAReviewCheckCannotPass", () => {
    const rules = [{ name: "check", sourceId: null }];
    expect(decideGate(facts({ required: rules })).reasons).toEqual(["checks_pending"]);
  });

  it("GivenDraftOrOtherBase_WhenDecided_ThenVetoed", () => {
    expect(decideGate(facts({ draft: true })).reasons).toEqual(["draft"]);
    expect(decideGate(facts({ intoDefaultBranch: false })).reasons).toEqual(["not_default_branch"]);
  });
});

describe("spike PRs (AI-99)", () => {
  const docsOnly = {
    items: [file("docs/spikes/AI-7.md"), file("docs/features.md")],
    complete: true,
  };

  it("GivenASpikeThatChangesOnlyDocs_WhenDecided_ThenNoDeviation", () => {
    expect(decideGate(facts({ ticketType: "spike", files: docsOnly }))).toMatchObject({
      wouldAutoMerge: true,
      reasons: [],
      outsideDocs: [],
      flag: false,
    });
  });

  it("GivenASpikeThatChangesProductCode_WhenDecided_ThenFlaggedAsADeviationWithThePaths", () => {
    const files = {
      items: [...docsOnly.items, file("apps/web/src/pages/BoardPage.tsx")],
      complete: true,
    };
    expect(decideGate(facts({ ticketType: "spike", files }))).toMatchObject({
      wouldAutoMerge: false,
      reasons: ["spike_outside_docs"],
      outsideDocs: ["apps/web/src/pages/BoardPage.tsx"],
      flag: true,
    });
  });

  it("GivenAFileMovedFromDocsIntoCode_WhenListed_ThenBothNamesCountAndOnlyTheCodeOneIsOutside", () => {
    expect(outsideDocs([file("src/notes.ts", "docs/notes.md")])).toEqual(["src/notes.ts"]);
    expect(outsideDocs([file("docs/notes.md", "src/notes.ts")])).toEqual(["src/notes.ts"]);
  });

  it("GivenLookalikeDirectories_WhenListed_ThenOnlyExactDocsCountsAsInside", () => {
    expect(outsideDocs([file("docsx/a.md"), file("Docs/b.ts"), file("docs/c.md")])).toEqual([
      "docsx/a.md",
      "Docs/b.ts",
    ]);
  });

  it("GivenAnyFacts_WhenTheTicketIsASpike_ThenTheVetoOnlyAddsReasonsAndNeverAllowsAMerge", () => {
    const variants: Partial<GateFacts>[] = [
      {},
      { files: docsOnly },
      { verification: [] },
      { draft: true },
      { files: { items: [file(".github/workflows/ci.yml")], complete: true } },
      { files: { items: [file("docs/a.md")], complete: false } },
      { checks: { items: [], complete: true } },
    ];
    for (const over of variants) {
      const before = decideGate(facts(over));
      const after = decideGate(facts({ ...over, ticketType: "spike" }));
      expect(after.reasons).toEqual(expect.arrayContaining(before.reasons));
      if (!before.wouldAutoMerge) expect(after.wouldAutoMerge).toBe(false);
      if (before.flag) expect(after.flag).toBe(true);
    }
  });

  it.each(["feature", "chore", "bug", null] as const)(
    "GivenA%sTicketThatChangesCode_WhenDecided_ThenTheGateIsAsToday",
    (ticketType) => {
      expect(decideGate(facts({ ticketType }))).toMatchObject({
        wouldAutoMerge: true,
        reasons: [],
        outsideDocs: [],
      });
    },
  );
});

describe("revertedPullRequest", () => {
  it("GivenGitHubsRevertBranchOrLine_WhenRead_ThenTheNumberIsFound", () => {
    expect(revertedPullRequest({ headRef: "revert-40-agent/AI-1/r", bodyFirstLine: "" })).toBe(40);
    expect(revertedPullRequest({ headRef: "x", bodyFirstLine: "Reverts a/b#41" })).toBe(41);
    expect(revertedPullRequest({ headRef: "x", bodyFirstLine: "Fixes a/b#41" })).toBeNull();
  });
});
