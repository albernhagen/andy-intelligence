import {
  CHANGE_RECORD_LIMITS,
  InMemoryChangeRecordStore,
  type ConfigChange,
  type NewTicket,
  type ReviewFinding,
  type Run,
  type Ticket,
  type ImproveRun,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  ChangeRecords,
  configChangeSignal,
  improveFixSignal,
  type ChangeRecordDeps,
} from "./change-records";
import { platformSignature } from "./platform-signature";

const MERGED = "2026-12-15T00:00:00.000Z";
const DAY = 86_400_000;
const at = (days: number) => new Date(Date.parse(MERGED) + days * DAY).toISOString();
const PR_URL = "https://github.com/o/r/pull/9";

const failure = { cause: "sandbox_blocked" as const, evidence: "blocked host x", platform: true };
const signature = platformSignature(failure);

function run(id: string, endedDay: number, over: Partial<Run> = {}): Run {
  return {
    id,
    projectId: "web",
    step: "build",
    status: "succeeded",
    endedAt: at(endedDay),
    scorerGrades: [],
    ...over,
  } as unknown as Run;
}

function finding(pull: number, kind: string, day: number): ReviewFinding {
  return {
    projectId: "web",
    repo: "o/r",
    pullNumber: pull,
    reviewer: "adversarial",
    severity: "should-fix",
    kind,
    title: "t",
    file: null,
    headSha: "abcdef1",
    recordedAt: at(day),
  };
}

const accepted = (id: string, diff: Record<string, unknown>, projectId = "web") =>
  ({
    id,
    projectId,
    status: "accepted",
    pullRequest: { number: 9, url: PR_URL },
    diff,
  }) as unknown as ConfigChange;

const findingDiff = {
  source: "review_findings",
  file: "AGENTS.md",
  kind: "missing-test",
  proposedText: "Add tests.",
  pulls: [{ repo: "o/r", number: 1 }],
  examples: [],
};

const fixTicket = {
  id: "t-fix",
  key: "AI-77",
  projectId: "ai",
  title: "Fix platform: sandbox blocked stopped WEB-3's build",
  body: `Intro\n\nPlatform signature: ${signature}\n\nFailed in project: web\n\nFix it.`,
} as unknown as Ticket;

function setup(input: {
  runs?: Run[];
  findings?: ReviewFinding[];
  changes?: ConfigChange[];
  /** AI-1120: the Improve runs `runs.get` finds. */
  improveRuns?: Run[];
  /** AI-1189: the Improve week records `improveRuns.get` finds (any week). */
  improveWeeks?: ImproveRun[];
  failTicket?: boolean;
}) {
  const clock = { now: new Date(MERGED) };
  const reads = { runs: 0, findings: 0, failNext: 0 };
  const filed: NewTicket[] = [];
  const store = new InMemoryChangeRecordStore();
  const deps: ChangeRecordDeps = {
    store,
    configChanges: {
      listAcceptedForPullRequest: async (url, limit) =>
        (input.changes ?? []).filter((c) => c.pullRequest?.url === url).slice(0, limit),
    },
    tracker: {
      getTicketByKey: async (_p, key) => (key === fixTicket.key ? fixTicket : null),
      getProject: async (id) => (["ai", "web"].includes(id) ? ({ id } as never) : null),
      listProjects: async () => [{ id: "ai" }, { id: "web" }] as never,
      createTicket: async (_p, ticket) => {
        if (input.failTicket) throw new Error("tracker down");
        filed.push(ticket);
        return { key: `AI-${filed.length + 900}` } as Ticket;
      },
    },
    runs: {
      get: async (id) => (input.improveRuns ?? []).find((r) => r.id === id) ?? null,
      listEndedBetween: async (projectId, from, to, limit) => {
        reads.runs++;
        const runs = (input.runs ?? []).filter(
          (r) => r.projectId === projectId && r.endedAt! >= from && r.endedAt! <= to,
        );
        return { runs: runs.slice(0, limit), complete: runs.length <= limit };
      },
    },
    improveRuns: {
      get: async (projectId) =>
        (input.improveWeeks ?? []).find((w) => w.projectId === projectId) ?? null,
    },
    findings: {
      recent: async () => {
        reads.findings++;
        if (reads.failNext > 0) {
          reads.failNext--;
          throw new Error("read failed");
        }
        return input.findings ?? [];
      },
      forPull: async () => [],
    },
    now: () => clock.now,
  };
  return { records: new ChangeRecords(deps), store, clock, reads, filed };
}

const rulesPr = {
  number: 9,
  url: PR_URL,
  headRef: "agent-rules/abc-1234abcd",
  state: "merged" as const,
  fromFork: false,
  intoDefaultBranch: true,
};
const fixPr = { ...rulesPr, number: 10, url: "https://github.com/o/p/pull/10", headRef: "AI-77/x" };

describe("ChangeRecords.merged", () => {
  it("GivenAnAcceptedFindingProposalsRulesPr_WhenItMerges_ThenOneRecordWithTheBeforeNumbers", async () => {
    const findings = [
      ...[1, 2, 3].map((n) => finding(n, "missing-test", -3)),
      ...[4, 5].map((n) => finding(n, "other", -2)),
      finding(6, "missing-test", -20), // before the window
    ];
    const { records, store } = setup({ findings, changes: [accepted("c1", findingDiff)] });
    const created = await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    expect(created).toHaveLength(1);
    const stored = await store.get("web", "config-c1");
    expect(stored).toMatchObject({
      source: "config_proposal",
      configChangeId: "c1",
      signal: { kind: "finding_kind", findingKind: "missing-test" },
      before: { from: at(-14), to: MERGED, count: 3, total: 5, complete: true },
      dueAt: at(14),
      verdict: null,
    });
    // A redelivery adds nothing.
    expect(await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED)).toEqual([]);
  });

  it("GivenATaskProposal_WhenItsPrMerges_ThenItsStepsTasksWithTheCauseAreCounted", async () => {
    const taskDiff = {
      source: "agent_tasks",
      file: "AGENTS.md",
      kind: "build-timed-out",
      step: "build",
      cause: "timed-out",
      proposedText: "Keep builds short.",
      tasks: [{ runId: "r1", ticketKey: null }],
    };
    const runs = [
      run("a", -1, { status: "failed", error: "deadline passed" }),
      run("b", -2),
      run("c", -3, { step: "refine" }),
    ];
    const { records } = setup({ runs, changes: [accepted("c2", taskDiff)] });
    const [record] = await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    expect(record?.signal).toEqual({ kind: "task_cause", step: "build", cause: "timed-out" });
    expect(record?.before).toMatchObject({ count: 1, total: 2 });
  });

  it("GivenAScorerProposal_WhenItsPrMerges_ThenOnlyTasksThatScorerGradedAreCounted", async () => {
    const taskDiff = {
      source: "agent_tasks",
      file: "AGENTS.md",
      kind: "build-failed-efficiency",
      step: "build",
      cause: "failed-efficiency",
      proposedText: "Plan before acting.",
      tasks: [{ runId: "r1", ticketKey: null }],
    };
    const grade = (scorer: string, passed: boolean) => ({ scorer, passed, reasoning: "r" });
    const runs = [
      run("a", -1, { scorerGrades: [grade("efficiency", false)] as never }),
      run("b", -2, { scorerGrades: [grade("efficiency", true)] as never }),
      run("c", -3, { scorerGrades: [grade("code_quality", false)] as never }),
      run("d", -4), // not sampled
      run("e", -5), // not sampled
    ];
    const { records } = setup({ runs, changes: [accepted("c9", taskDiff)] });
    const [record] = await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    expect(record?.signal).toEqual({
      kind: "task_cause",
      step: "build",
      cause: "failed-efficiency",
    });
    expect(record?.before).toMatchObject({ count: 1, total: 2 });
  });

  it("GivenAnotherProjectsChangeOnThePr_WhenItMerges_ThenNothingIsRecorded", async () => {
    const { records } = setup({ changes: [accepted("c3", findingDiff, "other")] });
    expect(await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED)).toEqual([]);
  });

  it("GivenAPlatformFixTicketsPr_WhenItMerges_ThenItsSignatureIsMeasuredInTheFailedProject", async () => {
    const runs = [
      run("a", -1, { status: "failed", failure }),
      run("b", -2),
      run("c", -2, { projectId: "ai" }),
    ];
    const { records, store } = setup({ runs });
    await records.merged({ id: "ai" }, "o/p", fixPr, "AI-77", MERGED);
    expect(await store.get("ai", "fix-t-fix")).toMatchObject({
      projectId: "web",
      sourceProjectId: "ai",
      source: "platform_fix",
      ticketKey: "AI-77",
      signal: { kind: "failure_signature", signature },
      before: { count: 1, total: 2 },
    });
  });

  it("GivenAnOrdinaryTicketOrAnUnmergedPr_WhenClosed_ThenNothingIsRecorded", async () => {
    const { records } = setup({ changes: [accepted("c1", findingDiff)] });
    expect(await records.merged({ id: "ai" }, "o/p", fixPr, "AI-1", MERGED)).toEqual([]);
    const closed = { ...rulesPr, state: "closed" as const };
    expect(await records.merged({ id: "web" }, "o/r", closed, null, MERGED)).toEqual([]);
  });

  it("GivenACostProposal_WhenReadForItsSignal_ThenItIsNotMeasured", () => {
    const diff = { ...findingDiff, source: "agent_tasks", step: "build", cause: "cost-above-norm" };
    expect(
      configChangeSignal({
        diff: { ...diff, kind: "build-cost", tasks: [{ runId: "r", ticketKey: null }] },
      }),
    ).toBeNull();
  });
});

describe("ChangeRecords.merged for Improve PRs (AI-1120)", () => {
  const improvePr = {
    ...rulesPr,
    number: 11,
    url: "https://github.com/o/p/pull/11",
    headRef: "improve/run-42",
  };
  const expectedSignal = {
    kind: "task_cause" as const,
    step: "build" as const,
    cause: "timed-out" as const,
  };
  const improveRun = run("run-42", -1, { projectId: "ai", step: "chat", expectedSignal });
  const tasks = [
    run("a", -1, { projectId: "ai", status: "failed", error: "deadline passed" }),
    run("b", -2, { projectId: "ai" }),
  ];

  it("GivenAnImprovePr_WhenItMerges_ThenOneRecordLinksItsRunAndExpectedSignal", async () => {
    const { records, store, filed } = setup({ runs: tasks, improveRuns: [improveRun] });
    const created = await records.merged({ id: "ai" }, "o/p", improvePr, null, MERGED);
    expect(created).toHaveLength(1);
    expect(await store.get("ai", "improve-run-42")).toMatchObject({
      projectId: "ai",
      sourceProjectId: "ai",
      source: "improve_pr",
      pullRequest: { repo: "o/p", number: 11 },
      signal: expectedSignal,
      before: { count: 1, total: 2 },
      verdict: null,
    });
    expect(filed).toEqual([]);
  });

  it("GivenAnImprovePrsMergeDeliveredTwice_WhenRecorded_ThenExactlyOneRecordIsKept", async () => {
    const { records, store, filed } = setup({ runs: tasks, improveRuns: [improveRun] });
    await records.merged({ id: "ai" }, "o/p", improvePr, null, MERGED);
    expect(await records.merged({ id: "ai" }, "o/p", improvePr, null, MERGED)).toEqual([]);
    expect(await store.listForSource("ai", 20)).toHaveLength(1);
    expect(filed).toEqual([]);
  });

  it.each([
    ["names no run id", "improve/"],
    ["names a run that doesn't exist", "improve/run-9"],
    ["is an ordinary branch name", "improve/docs-typo"],
    ["has a nested name", "improve/perf/cache"],
  ])("GivenAnImproveBranchThat %s_WhenItMerges_ThenNoRecordAndNoTicket", async (_case, headRef) => {
    const { records, store, filed } = setup({ improveRuns: [improveRun] });
    const pr = { ...improvePr, headRef };
    expect(await records.merged({ id: "ai" }, "o/p", pr, null, MERGED)).toEqual([]);
    expect(await store.listForSource("ai", 20)).toEqual([]);
    expect(filed).toEqual([]);
  });

  it.each([
    ["names another project's run", "improve/run-42", [{ ...improveRun, projectId: "web" }]],
    [
      "names a run with no expected signal",
      "improve/run-42",
      [{ ...improveRun, expectedSignal: null }],
    ],
  ])(
    "GivenAnImprovePrWhoseBranch %s_WhenItMerges_ThenNoRecordAndAToDoTicketForAndy",
    async (_case, headRef, improveRuns) => {
      const { records, store, filed } = setup({ improveRuns });
      const pr = { ...improvePr, headRef };
      expect(await records.merged({ id: "ai" }, "o/p", pr, null, MERGED)).toEqual([]);
      expect(await store.listForSource("ai", 20)).toEqual([]);
      expect(filed).toHaveLength(1);
      expect(filed[0]).toMatchObject({
        title: "Change record not written for Improve PR #11",
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "todo" },
      });
      expect(filed[0]?.body).toContain(improvePr.url);
    },
  );

  it("GivenTheWindowReadFails_WhenAnImprovePrMerges_ThenAndyGetsAToDoTicket", async () => {
    const findingRun = {
      ...improveRun,
      expectedSignal: { kind: "finding_kind" as const, findingKind: "missing-test" },
    };
    const { records, reads, filed } = setup({ improveRuns: [findingRun] });
    reads.failNext = 1;
    expect(await records.merged({ id: "ai" }, "o/p", improvePr, null, MERGED)).toEqual([]);
    expect(filed).toHaveLength(1);
    expect(filed[0]?.body).toContain("read failed");
  });

  it("GivenTheToDoTicketCantBeFiled_WhenTheRecordFails_ThenItDoesNotThrow", async () => {
    const { records } = setup({
      improveRuns: [{ ...improveRun, expectedSignal: null }],
      failTicket: true,
    });
    await expect(records.merged({ id: "ai" }, "o/p", improvePr, null, MERGED)).resolves.toEqual([]);
  });

  it("GivenAnOrdinaryPr_WhenItMerges_ThenNoRecordAndNoTicket", async () => {
    const { records, filed } = setup({ runs: tasks, improveRuns: [improveRun] });
    const ordinary = { ...improvePr, headRef: "agent/AI-5-x" };
    expect(await records.merged({ id: "ai" }, "o/p", ordinary, null, MERGED)).toEqual([]);
    expect(filed).toEqual([]);
  });

  it("GivenAnImprovePrFromAFork_WhenItMerges_ThenNothingIsRecordedOrFiled", async () => {
    const { records, filed } = setup({ runs: tasks, improveRuns: [improveRun] });
    const fork = { ...improvePr, fromFork: true };
    expect(await records.merged({ id: "ai" }, "o/p", fork, null, MERGED)).toEqual([]);
    expect(filed).toEqual([]);
  });
});

describe("ChangeRecords.pullRequestClosed", () => {
  it("GivenAMergedRulesPrEvent_WhenClosed_ThenItRecordsAndAnUnmergedOneDoesNot", async () => {
    const { records, store } = setup({ changes: [accepted("c1", findingDiff)] });
    const event = (state: "merged" | "closed") => ({
      kind: "pull_request" as const,
      deliveryId: "d1",
      projectId: "web",
      repo: "o/r",
      action: "closed",
      receivedAt: MERGED,
      pullRequest: {
        ...rulesPr,
        state,
        draft: false,
        title: "t",
        bodyFirstLine: "",
        headSha: "a",
        baseRef: "main",
      },
    });
    await records.pullRequestClosed({ id: "web", key: "WEB" }, event("closed"));
    expect(await store.get("web", "config-c1")).toBeNull();
    await records.pullRequestClosed({ id: "web", key: "WEB" }, event("merged"));
    expect(await store.get("web", "config-c1")).not.toBeNull();
  });
});

describe("ChangeRecords.pass", () => {
  const before = [0, 1, 2, 3, 4, 5].map((n) => finding(n, n < 4 ? "missing-test" : "x", -2));

  it("GivenAClosedWindowWithFewerFindings_WhenThePassRuns_ThenHelpedIsStored", async () => {
    const findings = [...before];
    const { records, store, clock } = setup({ findings, changes: [accepted("c1", findingDiff)] });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    findings.push(
      ...[10, 11, 12, 13, 14, 15].map((n) => finding(n, n === 10 ? "missing-test" : "y", 3)),
    );
    clock.now = new Date(at(13));
    expect(await records.pass()).toEqual({ decided: 0, extended: 0, failed: 0 });
    clock.now = new Date(at(15));
    expect(await records.pass()).toEqual({ decided: 1, extended: 0, failed: 0 });
    expect(await store.get("web", "config-c1")).toMatchObject({
      verdict: "helped",
      after: { count: 1, total: 6 },
      dueAt: null,
      decidedAt: at(15),
    });
  });

  it("GivenTooFewPrsAfter_WhenThePassRuns_ThenTheWindowExtendsOnceThenNotEnoughData", async () => {
    const { records, store, clock } = setup({
      findings: before,
      changes: [accepted("c1", findingDiff)],
    });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    clock.now = new Date(at(15));
    expect(await records.pass()).toEqual({ decided: 0, extended: 1, failed: 0 });
    expect(await store.get("web", "config-c1")).toMatchObject({
      extended: true,
      verdict: null,
      dueAt: at(28),
    });
    clock.now = new Date(at(29));
    await records.pass();
    expect((await store.get("web", "config-c1"))?.verdict).toBe("not_enough_data");
  });

  it("GivenMoreDueRecordsThanTheCap_WhenThePassRuns_ThenItReadsOnlyThePerPassCap", async () => {
    const changes = Array.from({ length: 8 }, (_, i) => accepted(`c${i}`, findingDiff));
    const { records, clock, reads } = setup({ findings: before, changes });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    reads.findings = 0;
    clock.now = new Date(at(15));
    const result = await records.pass();
    expect(result.decided + result.extended).toBe(CHANGE_RECORD_LIMITS.perPass);
    expect(reads.findings).toBe(CHANGE_RECORD_LIMITS.perPass);
  });

  it("GivenOneRecordsReadFails_WhenThePassRuns_ThenTheOtherRecordsAreStillDecided", async () => {
    const changes = [accepted("c1", findingDiff), accepted("c2", findingDiff)];
    const { records, store, clock, reads } = setup({ findings: before, changes });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    clock.now = new Date(at(15));
    reads.failNext = 1;
    expect(await records.pass()).toEqual({ decided: 0, extended: 1, failed: 1 });
    const stored = await Promise.all(["config-c1", "config-c2"].map((id) => store.get("web", id)));
    expect(stored.filter((r) => r?.extended)).toHaveLength(1);
  });

  it("GivenAFindingReadThatHitItsCapInsideTheWindow_WhenMeasured_ThenTheWindowIsIncomplete", async () => {
    const { maxFindings } = CHANGE_RECORD_LIMITS;
    const findings = Array.from({ length: maxFindings }, (_, n) =>
      finding(n % 50, n % 2 ? "missing-test" : "x", -1),
    );
    const { records, store } = setup({ findings, changes: [accepted("c1", findingDiff)] });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    expect((await store.get("web", "config-c1"))?.before.complete).toBe(false);
  });

  it("GivenACappedFindingReadThatReachesPastTheWindow_WhenMeasured_ThenTheWindowIsComplete", async () => {
    const { maxFindings } = CHANGE_RECORD_LIMITS;
    const findings = Array.from({ length: maxFindings }, (_, n) =>
      finding(n % 50, "missing-test", n === maxFindings - 1 ? -20 : -1),
    );
    const { records, store } = setup({ findings, changes: [accepted("c1", findingDiff)] });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    expect((await store.get("web", "config-c1"))?.before.complete).toBe(true);
  });

  it("GivenAPassRanThisHour_WhenMaybePassIsCalled_ThenItDoesNothing", async () => {
    const changes = Array.from({ length: 8 }, (_, i) => accepted(`c${i}`, findingDiff));
    const { records, clock, reads } = setup({ findings: before, changes });
    await records.merged({ id: "web" }, "o/r", rulesPr, null, MERGED);
    reads.findings = 0;
    clock.now = new Date(at(15));
    await records.maybePass();
    clock.now = new Date(Date.parse(at(15)) + 30 * 60_000);
    await records.maybePass();
    expect(reads.findings).toBe(CHANGE_RECORD_LIMITS.perPass);
    clock.now = new Date(Date.parse(at(15)) + 61 * 60_000);
    await records.maybePass();
    expect(reads.findings).toBe(8);
  });
});

describe("ChangeRecords.merged for per-fix Improve PRs (AI-1189)", () => {
  const improveRun = run("run-42", -1, { projectId: "ai", step: "improve", expectedSignal: null });
  const problem = (source: string, key: string) => ({
    source,
    key,
    title: "t",
    evidence: "e",
    change: "c",
    expectedSignal: "fewer findings",
    pullRequest: null,
    scope: "project",
    repo: "o/p",
    paths: ["a.ts"],
    keptPaths: [],
  });
  const week = {
    projectId: "ai",
    week: "2026-12-07",
    inputs: [],
    problems: [
      problem("failure_causes", "timeout"),
      problem("review_finding_kinds", "missing-test"),
    ],
    createdAt: MERGED,
    outcome: "recorded",
    reason: null,
    runId: "run-42",
  } as unknown as ImproveRun;
  const pr = (headRef: string) => ({
    ...rulesPr,
    number: 12,
    url: "https://github.com/o/p/pull/12",
    headRef,
  });

  it("GivenAFixWithAFindingKind_WhenItsPrMerges_ThenOneRecordPerFixMeasuresThatKind", async () => {
    const { records, store, filed } = setup({ improveRuns: [improveRun], improveWeeks: [week] });
    const created = await records.merged({ id: "ai" }, "o/p", pr("improve/run-42/2"), null, MERGED);
    expect(created).toHaveLength(1);
    expect(await store.get("ai", "improve-run-42-2")).toMatchObject({
      source: "improve_pr",
      pullRequest: { repo: "o/p", number: 12 },
      signal: { kind: "finding_kind", findingKind: "missing-test" },
    });
    expect(filed).toEqual([]);
  });

  it("GivenAFixWithNoMeasurableSignal_WhenItsPrMerges_ThenNoRecordAndNoTicket", async () => {
    const { records, store, filed } = setup({ improveRuns: [improveRun], improveWeeks: [week] });
    expect(await records.merged({ id: "ai" }, "o/p", pr("improve/run-42/1"), null, MERGED)).toEqual(
      [],
    );
    expect(await store.listForSource("ai", 20)).toEqual([]);
    expect(filed).toEqual([]);
  });

  it("GivenABranchNamingAFixTheRunDoesNotHave_WhenItMerges_ThenAToDoTicketForAndy", async () => {
    const { records, filed } = setup({ improveRuns: [improveRun], improveWeeks: [week] });
    expect(await records.merged({ id: "ai" }, "o/p", pr("improve/run-42/3"), null, MERGED)).toEqual(
      [],
    );
    expect(filed).toHaveLength(1);
  });

  it.each(["improve/run-42/4", "improve/run-42/1/x", "improve/run-42/0"])(
    "GivenTheBranch %s_WhenItMerges_ThenItIsNoImprovePr",
    async (headRef) => {
      const { records, filed } = setup({ improveRuns: [improveRun], improveWeeks: [week] });
      expect(await records.merged({ id: "ai" }, "o/p", pr(headRef), null, MERGED)).toEqual([]);
      expect(filed).toEqual([]);
    },
  );

  it("GivenEachSource_WhenItsSignalIsAsked_ThenOnlyAFindingKindMaps", () => {
    expect(improveFixSignal({ source: "review_finding_kinds", key: "missing-test" })).toEqual({
      kind: "finding_kind",
      findingKind: "missing-test",
    });
    expect(improveFixSignal({ source: "review_finding_kinds", key: "Bad_Kind" })).toBeNull();
    expect(improveFixSignal({ source: "failure_causes", key: "timeout" })).toBeNull();
    expect(improveFixSignal({ source: "blockers", key: "x" })).toBeNull();
  });
});
