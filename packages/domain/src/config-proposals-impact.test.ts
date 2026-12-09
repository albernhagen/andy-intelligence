import {
  buildRun,
  FindingImpact,
  ReviewFinding,
  TaskImpact,
  type Run,
  type RunMetrics,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { findingImpact, taskImpact, tasksOnPulls } from "./config-proposals-impact";
import { proposeFromFindings } from "./config-proposals";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const REPO = "albernhagen/andy-intelligence";

function finding(pullNumber: number, over: Partial<ReviewFinding> = {}): ReviewFinding {
  return ReviewFinding.parse({
    projectId: "ai",
    repo: REPO,
    pullNumber,
    reviewer: "adversarial",
    severity: "question",
    kind: "logic-error",
    title: "t",
    file: "packages/domain/src/a.ts",
    headSha: "abc1234",
    recordedAt: ago(100 - pullNumber),
    ...over,
  });
}

const METRICS: RunMetrics = {
  ciGreenFirstTry: true,
  reviewFailures: [],
  reviewBlockers: null,
  andyCommits: null,
  reworks: 0,
  costEstimateUsd: null,
};

let seq = 0;
function run(over: Partial<Run> = {}): Run {
  const id = over.id ?? `r${++seq}`;
  return {
    ...buildRun(
      {
        projectId: "ai",
        ticketId: `t-${id}`,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      },
      id,
      NOW,
    ),
    status: "succeeded",
    endedAt: ago(10),
    ...over,
  };
}

describe("findingImpact", () => {
  it("GivenFindingsAcrossPulls_WhenMeasured_ThenCountsShareBlockersFilesAndSpan", () => {
    const findings = [
      finding(5, { severity: "blocker", file: "b.ts" }),
      finding(5, { severity: "should-fix", file: "b.ts" }),
      finding(4, { severity: "question" }),
      finding(3, { severity: "high", reviewer: "security", file: null }),
    ];

    const impact = findingImpact("logic-error", findings, 10, []);

    expect(FindingImpact.parse(impact)).toEqual(impact);
    expect(impact).toMatchObject({
      pulls: 3,
      pullsWithFindings: 10,
      findings: 4,
      blockingFindings: 3,
      blockingPulls: 2,
      severities: { blocker: 1, "should-fix": 1, question: 1, high: 1 },
      files: ["b.ts", "packages/domain/src/a.ts"],
      firstSeen: ago(97),
      lastSeen: ago(95),
      tasks: null,
    });
    expect(impact.problem).toBe(
      "PR reviews flagged `logic-error` (code that does the wrong thing) 4 times on 3 of the 10 recent PRs with review findings (30%). 2 PRs were held by a blocking finding.",
    );
  });

  it("GivenNoBlockingFinding_WhenMeasured_ThenTheProblemSaysNoneBlocked", () => {
    const impact = findingImpact("missing-test", [finding(1), finding(2), finding(3)], 3, []);
    expect(impact.blockingPulls).toBe(0);
    expect(impact.problem).toContain("(100%). None blocked a PR.");
  });

  it("GivenAFilePathWithMarkup_WhenMeasured_ThenItIsFlattened", () => {
    const impact = findingImpact("edge-case", [finding(1, { file: "a/[x](y).ts" })], 1, []);
    expect(impact.files).toEqual(["a/_x__y_.ts"]);
  });

  it("GivenAgentTasksOnThePulls_WhenMeasured_ThenTheirRoundsReworksAndCostCount", () => {
    const runs = [
      run({
        links: { pullRequest: `https://github.com/${REPO}/pull/5` },
        costUsd: 2.5,
        metrics: { ...METRICS, reviewFailures: ["adversarial@a", "adversarial@b"], reworks: 1 },
      }),
      run({
        links: { pullRequest: `https://github.com/${REPO}/pull/4` },
        costUsd: 1.25,
        metrics: { ...METRICS, ciGreenFirstTry: false },
      }),
      // Another PR: not counted.
      run({ links: { pullRequest: `https://github.com/${REPO}/pull/99` }, costUsd: 50 }),
      run({ links: {}, costUsd: 50 }),
    ];

    const impact = findingImpact("logic-error", [finding(5), finding(4), finding(3)], 8, runs);

    expect(impact.tasks).toEqual({
      tasks: 2,
      failedReviewRounds: 2,
      ciRedFirstTry: 1,
      reworks: 1,
      costUsd: 3.75,
    });
    expect(impact.problem).toContain(
      "Agent tasks on these PRs: 2 failed review rounds, 1 red first CI, 1 rework, $3.75 of agent time.",
    );
  });

  it("GivenARepoNameInAnotherCase_WhenMatchingTasks_ThenItStillMatches", () => {
    const runs = [
      run({ links: { pullRequest: "https://github.com/Albernhagen/Andy-Intelligence/pull/5" } }),
    ];
    expect(tasksOnPulls(new Set([`${REPO}#5`]), runs)?.tasks).toBe(1);
  });

  it("GivenUnpricedTasks_WhenMeasured_ThenCostIsNullAndNoExtraRoundsIsSaid", () => {
    const runs = [run({ links: { pullRequest: `https://github.com/${REPO}/pull/5` } })];
    const impact = findingImpact("logic-error", [finding(5)], 1, runs);
    expect(impact.tasks?.costUsd).toBeNull();
    expect(impact.problem).toContain("Agent tasks on these PRs: no extra rounds.");
  });
});

describe("proposeFromFindings impact", () => {
  it("GivenARepeatedKind_WhenProposed_ThenTheDiffCarriesImpactAndTheReasonIsItsProblem", () => {
    const findings = [
      finding(3),
      finding(3),
      finding(2),
      finding(1),
      finding(9, { kind: "missing-docs" }),
    ];

    const [p] = proposeFromFindings("ai", findings);

    expect(p?.diff.impact).toMatchObject({ pulls: 3, pullsWithFindings: 4, findings: 4 });
    expect(p?.reason).toBe(p?.diff.impact?.problem);
  });

  it("GivenADecidedKind_WhenProposedAgain_ThenOnlyFindingsAfterTheDecisionCount", () => {
    const findings = [finding(9), finding(8), finding(7), finding(1)];
    const decidedAt = new Map([["logic-error", ago(95)]]);

    const [p] = proposeFromFindings("ai", findings, undefined, decidedAt);

    expect(p?.diff.impact).toMatchObject({ pulls: 3, findings: 3, pullsWithFindings: 4 });
  });
});

describe("kind lookups", () => {
  it("GivenAKindNamedLikeAnObjectProperty_WhenProposed_ThenNoPrototypeTextLeaksIn", () => {
    const findings = [1, 2, 3].map((n) => finding(n, { kind: "constructor" }));
    const [p] = proposeFromFindings("ai", findings);
    expect(p?.diff.impact?.problem).not.toContain("function");
    expect(p?.diff.proposedText).not.toContain("function");
    expect(p?.diff.proposedText).toContain("check the change for this kind of problem");
  });
});

describe("proposeFromFindings skip", () => {
  it("GivenASkippedKind_WhenProposed_ThenItIsNotProposedButItsPullsStillCount", () => {
    const findings = [
      ...[1, 2, 3].map((n) => finding(n)),
      ...[4, 5, 6].map((n) => finding(n, { kind: "authz" })),
    ];

    const proposals = proposeFromFindings(
      "ai",
      findings,
      undefined,
      undefined,
      [],
      new Set(["authz"]),
    );

    expect(proposals.map((p) => p.diff.kind)).toEqual(["logic-error"]);
    expect(proposals[0]?.diff.impact?.pullsWithFindings).toBe(6);
  });
});

describe("taskImpact", () => {
  it("GivenTasksWithCostAndTimes_WhenMeasured_ThenShareTicketsCostAndHours", () => {
    const tasks = [
      run({ startedAt: ago(130), endedAt: ago(10), costUsd: 1.1, ticketId: "t-a" }),
      run({ startedAt: ago(70), endedAt: ago(40), costUsd: 0.9, ticketId: "t-a" }),
      run({ startedAt: null, endedAt: ago(20), costUsd: null, ticketId: "t-b" }),
    ];

    const impact = taskImpact(
      "build",
      "had a required check fail on the first try",
      tasks,
      12,
      ["t-a", "t-a", "t-b"],
      30,
    );

    expect(TaskImpact.parse(impact)).toEqual(impact);
    expect(impact).toMatchObject({
      tasks: 3,
      stepTasks: 12,
      tickets: 2,
      costUsd: 2,
      hours: 2.5,
      windowDays: 30,
      firstSeen: ago(40),
      lastSeen: ago(10),
    });
    expect(impact.problem).toBe(
      "3 of the last 12 build agent tasks (25%) had a required check fail on the first try, on 2 tickets in 30 days. Those tasks used $2.00 and 2.5 hours.",
    );
  });

  it("GivenNoCostOrTimes_WhenMeasured_ThenTheProblemHasNoSpendSentence", () => {
    const impact = taskImpact("plan", "timed out", [run({ startedAt: null })], 1, [], 30);
    expect(impact).toMatchObject({ costUsd: null, hours: null, tickets: 0 });
    expect(impact.problem).toBe(
      "1 of the last 1 plan agent tasks (100%) timed out, on 0 tickets in 30 days.",
    );
  });
});

describe("recommendation", () => {
  it("GivenAGenericKind_WhenMeasured_ThenRejectIsRecommended", () => {
    const impact = findingImpact("logic-error", [finding(1)], 1, []);
    expect(impact.recommendation.verdict).toBe("reject");
    expect(impact.recommendation.why).toContain("Too generic");
  });

  it("GivenASpecificKindThatHeldPulls_WhenMeasured_ThenAcceptSaysHowManyItHeld", () => {
    const impact = findingImpact("authz", [finding(1, { severity: "blocker" }), finding(2)], 2, []);
    expect(impact.recommendation).toEqual({
      verdict: "accept",
      why: "A specific rule can prevent it: agents check for it before the PR opens. It held 1 PR in review.",
    });
  });

  it("GivenASpecificKind_WhenProposed_ThenTheRuleIsItsSpecificRule", () => {
    const findings = [1, 2, 3].map((n) => finding(n, { kind: "authz" }));
    const [p] = proposeFromFindings("ai", findings);
    expect(p?.diff.proposedText).toContain("Check the caller's access on every project");
    expect(p?.diff.proposedText).not.toContain("check the change for this kind of problem");
  });
});

describe("one source repeating (AI-680)", () => {
  const onOneFile = (file: string) =>
    [16, 18, 19, 20, 22, 23].map((n) =>
      finding(n, { kind: "missing-test", severity: "should-fix", file }),
    );

  it("GivenMostFindingsOnOneBaselineFile_WhenMeasured_ThenRejectSaysFixItInThePlatform", () => {
    const impact = findingImpact(
      "missing-test",
      onOneFile("scripts/format-edited-file.mjs"),
      10,
      [],
    );
    expect(impact.recommendation.verdict).toBe("reject");
    expect(impact.recommendation.why).toBe(
      "One file repeating, not a pattern: 6 of 6 findings are on `scripts/format-edited-file.mjs`, a platform baseline file the project can't change. A rule here won't fix it; fix the file in the platform (project AI).",
    );
  });

  it("GivenMostFindingsOnOneProjectFile_WhenMeasured_ThenRejectNamesTheFile", () => {
    const findings = [
      ...onOneFile("src/a.ts"),
      finding(24, { kind: "missing-test", file: "b.ts" }),
    ];
    const impact = findingImpact("missing-test", findings, 10, []);
    expect(impact.recommendation.verdict).toBe("reject");
    expect(impact.recommendation.why).toContain("6 of 7 findings are on `src/a.ts`");
    expect(impact.recommendation.why).toContain("fix that file, or the ticket");
  });

  it("GivenFindingsSpreadAcrossFiles_WhenMeasured_ThenTheSpecificRuleIsAccepted", () => {
    const findings = [1, 2, 3].map((n) => finding(n, { kind: "missing-test", file: `f${n}.ts` }));
    expect(findingImpact("missing-test", findings, 3, []).recommendation.verdict).toBe("accept");
  });

  it("GivenEveryPullFromOneTicket_WhenMeasured_ThenRejectSaysOneTicketRetrying", () => {
    const findings = [1, 2, 3].map((n) => finding(n, { kind: "missing-test", file: `f${n}.ts` }));
    const runs = [1, 2, 3].map((n) =>
      run({ ticketId: "t-same", links: { pullRequest: `https://github.com/${REPO}/pull/${n}` } }),
    );
    const impact = findingImpact("missing-test", findings, 3, runs);
    expect(impact.recommendation.verdict).toBe("reject");
    expect(impact.recommendation.why).toContain("One ticket retrying");
  });

  it("GivenPullsFromSeveralTickets_WhenMeasured_ThenTheOneTicketRuleDoesNotApply", () => {
    const findings = [1, 2, 3].map((n) => finding(n, { kind: "missing-test", file: `f${n}.ts` }));
    const runs = [1, 2, 3].map((n) =>
      run({ ticketId: `t-${n}`, links: { pullRequest: `https://github.com/${REPO}/pull/${n}` } }),
    );
    expect(findingImpact("missing-test", findings, 3, runs).recommendation.verdict).toBe("accept");
  });

  it("GivenTaskCausesAllOnOneTicket_WhenMeasured_ThenRejectSaysOneTicketRetrying", () => {
    const impact = taskImpact("build", "timed out", [run(), run(), run()], 5, ["t", "t", "t"], 30);
    expect(impact.recommendation.verdict).toBe("reject");
    expect(impact.recommendation.why).toContain("all 3 tasks were on one ticket");
  });

  it("GivenATicketlessTask_WhenTheOthersShareATicket_ThenTheOneTicketRuleDoesNotApply", () => {
    const impact = taskImpact("build", "timed out", [run(), run(), run()], 5, ["t"], 30);
    expect(impact.recommendation.verdict).toBe("accept");
  });
});
