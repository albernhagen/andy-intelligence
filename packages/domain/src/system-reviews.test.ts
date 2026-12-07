import {
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemorySystemReviewStore,
  type CodeHostEvent,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECURITY_REVIEW_REPORT,
  SystemReviewService,
  milestoneReviewRuns,
  parseSecurityReport,
  securityRun,
} from "./system-reviews";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const SHA = "b".repeat(40);

const record = {
  version: 1,
  coverage: [{ scope: "areas", label: "Security area files", required: 30, read: 30, floor: 1 }],
  openRisks: [
    { id: "R-AI-9", severity: "low", title: "Low one" },
    { id: "R28", severity: "high", title: "Deployer federates by branch" },
  ],
  openRisksTotal: 3,
  openRisksBySeverity: { critical: 0, high: 1, medium: 1, low: 1 },
};
const report = (block: unknown = record, result = "pass") =>
  [
    "---",
    "last_run: 2026-12-06",
    `result: ${result}`,
    "---",
    "",
    "# System security review coverage",
    "",
    ...(block === null
      ? []
      : ["<!-- system-review-record", JSON.stringify(block).replace(/>/g, "\\u003e"), "-->"]),
    "",
  ].join("\n");

const merged = (
  over: Partial<Extract<CodeHostEvent, { kind: "pull_request" }>["pullRequest"]> = {},
) =>
  ({
    kind: "pull_request",
    deliveryId: "d1",
    projectId: "p1",
    repo: "o/r",
    action: "closed",
    receivedAt: "2026-12-06T11:00:00.000Z",
    pullRequest: {
      number: 553,
      state: "merged",
      draft: false,
      title: "Security: system review 2026-12-03",
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: "security/system-review-2026-12-03-47140608782",
      headSha: "c".repeat(40),
      baseRef: "main",
      url: "https://github.com/o/r/pull/553",
      mergeSha: SHA,
      ...over,
    },
  }) as CodeHostEvent;

describe("parseSecurityReport", () => {
  it("GivenAReportWithItsBlock_WhenParsed_ThenResultAndRecord", () => {
    const parsed = parseSecurityReport(report());
    expect(parsed.result).toBe("pass");
    expect(parsed.record?.openRisks).toHaveLength(2);
  });

  it("GivenAReportBeforeAI583_WhenParsed_ThenNoRecordAndNotMalformed", () => {
    expect(parseSecurityReport(report(null))).toMatchObject({ record: null, malformed: false });
  });

  it("GivenAMalformedOrCutOffBlock_WhenParsed_ThenMalformed", () => {
    expect(parseSecurityReport(report({ version: 2 })).malformed).toBe(true);
    expect(parseSecurityReport(report("x")).malformed).toBe(true);
    const broken = report().replace('"version":1', '"version":1,,');
    expect(parseSecurityReport(broken)).toMatchObject({
      result: "pass",
      record: null,
      malformed: true,
    });
    const cut = report().split("-->")[0]!;
    expect(parseSecurityReport(cut).malformed).toBe(true);
  });
});

describe("securityRun", () => {
  const source = {
    kind: "security_review_pr" as const,
    repo: "o/r",
    number: 553,
    url: "https://github.com/o/r/pull/553",
    mergeSha: SHA,
  };

  it("GivenOpenRisks_WhenMapped_ThenWorstFirstFindingsAndCountsOverTheList", () => {
    const run = securityRun({
      projectId: "p1",
      source,
      report: parseSecurityReport(report()),
      at: NOW.toISOString(),
    });
    expect(run).toMatchObject({
      id: "security-o-r-553",
      type: "security",
      verdict: "concerns",
      findingsTotal: 3,
      severityCounts: { critical: 0, high: 1, medium: 1, low: 1 },
      coverage: [{ scope: "areas", required: 30, read: 30 }],
    });
    expect(run.findings.map((f) => f.id)).toEqual(["R28", "R-AI-9"]);
    expect(run.findings[0]).toMatchObject({ status: "open", ticketKey: null, reason: null });
    expect(run.summary).toContain("3 open risk(s), 2 listed");
  });

  it("GivenAnOpenCritical_WhenMapped_ThenFail", () => {
    const critical = {
      ...record,
      openRisks: [{ id: "R1", severity: "critical", title: "Bad" }],
      openRisksTotal: 1,
      openRisksBySeverity: { critical: 1, high: 0, medium: 0, low: 0 },
    };
    const run = securityRun({
      projectId: "p1",
      source,
      report: parseSecurityReport(report(critical)),
      at: NOW.toISOString(),
    });
    expect(run.verdict).toBe("fail");
  });

  it("GivenAShallowOrUnlistedReport_WhenMapped_ThenFailOrSaysRisksArentCounted", () => {
    const shallow = securityRun({
      projectId: "p1",
      source,
      report: parseSecurityReport(report(record, "shallow")),
      at: NOW.toISOString(),
    });
    expect(shallow.verdict).toBe("fail");
    const old = securityRun({
      projectId: "p1",
      source,
      report: parseSecurityReport(report(null)),
      at: NOW.toISOString(),
    });
    // Risks weren't counted, so never a clean pass.
    expect(old).toMatchObject({ verdict: "concerns", findings: [], findingsTotal: 0 });
    expect(old.summary).toMatch(/no risk list/);
  });
});

describe("SystemReviewService.recordSecurityReviewMerge", () => {
  let store: InMemorySystemReviewStore;
  let service: SystemReviewService;
  let readFile: ReturnType<
    typeof vi.fn<(repo: string, path: string, ref: string) => Promise<string | null>>
  >;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    store = new InMemorySystemReviewStore();
    service = new SystemReviewService(
      store,
      new InMemoryMilestoneReviewStore(),
      new InMemoryMilestoneStore(),
      () => NOW,
    );
    readFile = vi.fn(
      async (_repo: string, _path: string, _ref: string) => report() as string | null,
    );
  });

  it("GivenAMergedReviewPR_WhenRecorded_ThenOneSecurityRunFromOneReadAtTheMergeCommit", async () => {
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("recorded");
    expect(readFile).toHaveBeenCalledExactlyOnceWith("o/r", SECURITY_REVIEW_REPORT, SHA);
    const [run] = await store.list("p1", 10);
    expect(run).toMatchObject({
      type: "security",
      ranAt: "2026-12-06T11:00:00.000Z",
      recordedAt: NOW.toISOString(),
      source: { kind: "security_review_pr", repo: "o/r", number: 553, mergeSha: SHA },
    });
  });

  it("GivenTheRepoPreviousReviewDecidedARisk_WhenTheNextMerges_ThenTheSameRiskKeepsTheDecision", async () => {
    await service.recordSecurityReviewMerge(merged(), { readFile });
    const [first] = await store.list("p1", 10);
    await store.update("p1", first!.id, (r) =>
      r
        ? {
            ...r,
            findings: r.findings.map((f) =>
              f.id === "R28" ? { ...f, status: "dismissed" as const, reason: "Accepted." } : f,
            ),
          }
        : null,
    );
    await service.recordSecurityReviewMerge(
      merged({ number: 600, url: "https://github.com/o/r/pull/600" }),
      { readFile },
    );
    const next = (await store.list("p1", 10)).find((r) => r.id !== first!.id);
    expect(next?.findings.find((f) => f.id === "R28")).toMatchObject({
      status: "dismissed",
      reason: "Accepted.",
    });
    expect(next?.findings.find((f) => f.id === "R-AI-9")?.status).toBe("open");
  });

  it("GivenARecordedMerge_WhenRedelivered_ThenNothingIsRead", async () => {
    await service.recordSecurityReviewMerge(merged(), { readFile });
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("skipped");
    expect(readFile).toHaveBeenCalledOnce();
  });

  it.each([
    ["another PR", { title: "AI-1: Something", headRef: "m1/x" }],
    ["a look-alike title on another branch", { headRef: "feature/x" }],
    ["a fork", { fromFork: true }],
    ["closed unmerged", { state: "closed" as const }],
    ["a merge into another branch", { intoDefaultBranch: false }],
    ["no merge commit", { mergeSha: null }],
  ])(
    "GivenAPullRequestThatIsNotAMergedReview (%s)_WhenSeen_ThenSkippedWithoutAnyRead",
    async (_, over) => {
      expect(await service.recordSecurityReviewMerge(merged(over), { readFile })).toBe("skipped");
      expect(readFile).not.toHaveBeenCalled();
      expect(await store.list("p1", 10)).toEqual([]);
    },
  );

  it("GivenAMalformedBlock_WhenRecorded_ThenNothingStoredSoARedeliveryReadsAgain", async () => {
    readFile.mockResolvedValueOnce(report({ version: 2 }));
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("skipped");
    expect(await store.list("p1", 10)).toEqual([]);
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("recorded");
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("GivenTheReadFailsOrTheReportIsMissing_WhenRecorded_ThenSkippedAndNeverThrows", async () => {
    readFile.mockRejectedValueOnce(new Error("quota"));
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("skipped");
    readFile.mockResolvedValueOnce(null);
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("skipped");
    expect(await store.list("p1", 10)).toEqual([]);
    // A later redelivery retries.
    expect(await service.recordSecurityReviewMerge(merged(), { readFile })).toBe("recorded");
  });
});

describe("SystemReviewService.recordMilestoneReview", () => {
  it("GivenNoReviewOrAFailingStore_WhenRecorded_ThenNothingAndNeverThrows", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const store = new InMemorySystemReviewStore();
    const reviews = new InMemoryMilestoneReviewStore();
    const service = new SystemReviewService(
      store,
      reviews,
      new InMemoryMilestoneStore(),
      () => NOW,
    );
    await service.recordMilestoneReview("p1", "m1");
    expect(await store.list("p1", 10)).toEqual([]);
    vi.spyOn(reviews, "get").mockRejectedValueOnce(new Error("down"));
    await expect(service.recordMilestoneReview("p1", "m1")).resolves.toBeUndefined();
  });

  it("GivenOneSectionWriteFails_WhenRecorded_ThenTheOtherSectionsAreStillRecorded", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const store = new InMemorySystemReviewStore();
    const reviews = new InMemoryMilestoneReviewStore();
    const section = { summary: "Fine.", findings: [] };
    await reviews.put(
      {
        projectId: "p1",
        milestoneId: "m1",
        status: "waiting",
        starts: 1,
        runId: "r1",
        auto: true,
        startedBy: "system",
        startedAt: NOW.toISOString(),
        error: null,
        output: { summary: "S", architecture: section, security: section, product: section },
        outputRunId: "r1",
        decisions: {},
        doneBy: null,
        doneAt: null,
        updatedAt: NOW.toISOString(),
      },
      null,
    );
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation((run) =>
      run.type === "security" ? Promise.reject(new Error("write failed")) : put(run),
    );
    const service = new SystemReviewService(
      store,
      reviews,
      new InMemoryMilestoneStore(),
      () => NOW,
    );
    await service.recordMilestoneReview("p1", "m1");
    expect((await store.list("p1", 10)).map((r) => r.type).sort()).toEqual([
      "architecture",
      "product",
    ]);
  });
});

describe("milestoneReviewRuns", () => {
  it("GivenAClaimWithNoTicketYet_WhenMirrored_ThenItCarriesTheClaimTimeSoItCanGoStale", () => {
    const finding = {
      title: "Two schedulers",
      severity: "medium" as const,
      evidence: "x",
      suggestedTicket: { title: "One", body: "b" },
      epicKey: null,
    };
    const section = { summary: "Fine.", findings: [] };
    const [arch] = milestoneReviewRuns({
      review: {
        projectId: "p1",
        milestoneId: "m1",
        status: "waiting",
        starts: 1,
        runId: "r1",
        auto: true,
        startedBy: "system",
        startedAt: NOW.toISOString(),
        error: null,
        output: {
          summary: "S",
          architecture: { summary: "A", findings: [finding] },
          security: section,
          product: section,
        },
        outputRunId: "r1",
        decisions: {
          "architecture-1": {
            state: "ticketed",
            ticketId: null,
            ticketKey: null,
            reason: null,
            decidedBy: "user:andy",
            decidedAt: "2026-12-06T11:00:00.000Z",
          },
        },
        doneBy: null,
        doneAt: null,
        updatedAt: NOW.toISOString(),
      },
      milestoneName: "M1",
      firstRecorded: () => null,
      at: NOW.toISOString(),
    });
    expect(arch?.findings[0]).toMatchObject({
      status: "ticketed",
      ticketKey: null,
      decidedAt: "2026-12-06T11:00:00.000Z",
    });
  });
});
