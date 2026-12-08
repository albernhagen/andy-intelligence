import {
  FINDING_CLAIM_STALE_MS,
  InMemorySystemReviewStore,
  InMemorySystemReviewSummaryStore,
  InMemoryWorkTracker,
  type MilestoneReview,
  type Project,
  type SystemReviewRun,
} from "@andy/contracts";
import { systemReviewRun, systemReviewSummary } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SystemReviewsPage,
  carryDecisions,
  projectSystemReviews,
  reviewStart,
  systemFindingMarker,
} from "./system-reviews-page";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const OWNER = "user:uid-1" as const;
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY).toISOString();

const project = (over: Partial<Project> = {}) =>
  ({ id: "p1", key: "P", name: "Proj", repos: ["o/r"], ...over }) as Project;

const security = (over: Partial<SystemReviewRun> = {}) =>
  systemReviewRun({
    ranAt: daysAgo(3),
    findings: [
      {
        id: "R1",
        severity: "high",
        title: "Broad token",
        evidence: "",
        status: "open",
        ticketKey: null,
        reason: null,
      },
      {
        id: "R2",
        severity: "low",
        title: "Log names",
        evidence: "",
        status: "open",
        ticketKey: null,
        reason: null,
      },
    ],
    severityCounts: { critical: 0, high: 1, medium: 0, low: 2 },
    findingsTotal: 3,
    ...over,
  });

const milestoneRun = (over: Partial<SystemReviewRun> = {}) =>
  systemReviewRun({
    id: "milestone-m1-run1-architecture",
    type: "architecture",
    ranAt: daysAgo(20),
    source: {
      kind: "milestone_review",
      milestoneId: "m1",
      milestoneName: "M1",
      reviewRunId: "run1",
    },
    findings: [
      {
        id: "architecture-1",
        severity: "medium",
        title: "Two schedulers",
        evidence: "x",
        status: "open",
        ticketKey: null,
        reason: null,
      },
    ],
    severityCounts: { critical: 0, high: 0, medium: 1, low: 0 },
    findingsTotal: 1,
    ...over,
  });

describe("projectSystemReviews", () => {
  it("GivenRunsOfSomeTypes_WhenRead_ThenOneRowPerTypeWithLatestAgeStaleAndOpenCounts", () => {
    const older = security({ id: "old", ranAt: daysAgo(10) });
    const page = projectSystemReviews(
      project(),
      [security(), older, milestoneRun()],
      NOW.getTime(),
    );
    expect(page.types.map((t) => t.type)).toEqual([
      "architecture",
      "security",
      "design",
      "product",
    ]);
    const [arch, sec, design] = page.types;
    expect(sec).toMatchObject({ ageDays: 3, stale: false });
    expect(sec?.latest?.id).toBe("security-o-r-7");
    // The unlisted third finding still counts as open.
    expect(sec?.openCounts).toEqual({ critical: 0, high: 1, medium: 0, low: 2 });
    expect(arch).toMatchObject({ ageDays: 20, stale: true });
    expect(design).toMatchObject({ latest: null, ageDays: null, stale: true });
  });

  it("GivenDecidedFindings_WhenCounted_ThenOnlyOpenOnesCount", () => {
    const run = security();
    run.findings[0]!.status = "dismissed";
    const page = projectSystemReviews(project(), [run], NOW.getTime());
    expect(page.types[1]?.openCounts).toEqual({ critical: 0, high: 0, medium: 0, low: 2 });
  });
});

describe("projectSystemReviews re-carries decisions", () => {
  it("GivenARiskDecidedOnThePreviousRunAfterTheNewOneWasRecorded_WhenRead_ThenTheLatestShowsIt", () => {
    const previous = security({ id: "old", ranAt: daysAgo(10) });
    previous.findings[0] = { ...previous.findings[0]!, status: "dismissed", reason: "Fine." };
    const page = projectSystemReviews(project(), [security(), previous], NOW.getTime());
    const sec = page.types[1];
    expect(sec?.latest?.id).toBe("security-o-r-7");
    expect(sec?.latest?.findings[0]).toMatchObject({ status: "dismissed", reason: "Fine." });
    expect(sec?.openCounts.high).toBe(0);
  });

  it("GivenAPreviousRunOfAnotherRepo_WhenRead_ThenNothingCarries", () => {
    const other = security({
      id: "other",
      ranAt: daysAgo(10),
      source: { ...security().source, repo: "o/other" } as SystemReviewRun["source"],
    });
    other.findings[0] = { ...other.findings[0]!, status: "dismissed", reason: "Fine." };
    const page = projectSystemReviews(project(), [security(), other], NOW.getTime());
    expect(page.types[1]?.latest?.findings[0]?.status).toBe("open");
  });
});

describe("reviewStart", () => {
  it("GivenARepo_WhenSecurity_ThenTheWorkflowRunPage", () => {
    expect(reviewStart(project(), "security")).toEqual({
      label: "Run security review",
      href: "https://github.com/o/r/actions/workflows/system-security-review.yml",
      external: true,
    });
  });

  it("GivenNoRepo_WhenSecurity_ThenNone_AndArchitectureOpensTheRoadmap", () => {
    expect(reviewStart(project({ repos: [] }), "security")).toBeNull();
    expect(reviewStart(project(), "architecture")?.href).toBe("/p/p1/roadmap");
    expect(reviewStart(project(), "design")?.href).toBe("/p/p1/settings#automation");
  });
});

describe("carryDecisions", () => {
  it("GivenThePreviousRunDecidedARisk_WhenANewRunHasIt_ThenTheDecisionCarries", () => {
    const prev = security();
    prev.findings[0] = { ...prev.findings[0]!, status: "ticketed", ticketKey: "P-9" };
    prev.findings[1] = { ...prev.findings[1]!, status: "dismissed", reason: "Fine." };
    const next = carryDecisions(security({ id: "new" }), prev);
    expect(next.findings.map((f) => [f.status, f.ticketKey, f.reason])).toEqual([
      ["ticketed", "P-9", null],
      ["dismissed", null, "Fine."],
    ]);
  });

  it("GivenAClaimInFlight_WhenCarried_ThenNotCarried", () => {
    const prev = security();
    prev.findings[0] = { ...prev.findings[0]!, status: "ticketed", ticketKey: null };
    expect(carryDecisions(security({ id: "new" }), prev).findings[0]?.status).toBe("open");
    expect(carryDecisions(security(), null)).toEqual(security());
  });
});

describe("projectSystemReviews summaries (AI-593)", () => {
  it("GivenStoredWeeks_WhenRead_ThenDoneOnlyNewestFirst", () => {
    const page = projectSystemReviews(project(), [], NOW.getTime(), [
      systemReviewSummary({ week: "2026-11-23" }),
      systemReviewSummary({ week: "2026-12-07", status: "failed" }),
      systemReviewSummary({ week: "2026-11-30" }),
    ]);
    expect(page.summaries.map((s) => s.week)).toEqual(["2026-11-30", "2026-11-23"]);
  });

  it("GivenTheSummaryStore_WhenAPageIsRead_ThenTheProjectHasHistoryAndAllHasTheLatest", async () => {
    const tracker = new InMemoryWorkTracker(() => NOW);
    const p = await tracker.createProject({ name: "Proj", key: "P", repos: ["o/r"] });
    const summaries = new InMemorySystemReviewSummaryStore();
    for (const week of ["2026-11-23", "2026-11-30"]) {
      await summaries.update(p.id, week, () => systemReviewSummary({ projectId: p.id, week }));
    }
    const page = new SystemReviewsPage(
      new InMemorySystemReviewStore(),
      tracker,
      new TicketService(tracker, null, null, () => NOW),
      { get: () => Promise.resolve(null) },
      null,
      () => NOW,
      summaries,
    );
    expect((await page.project(p.id)).summaries.map((s) => s.week)).toEqual([
      "2026-11-30",
      "2026-11-23",
    ]);
    const [all] = await page.all(() => Promise.resolve(true));
    expect(all?.summaries.map((s) => s.week)).toEqual(["2026-11-30"]);
  });
});

describe("SystemReviewsPage", () => {
  let store: InMemorySystemReviewStore;
  let tracker: InMemoryWorkTracker;
  let tickets: TicketService;
  let projectId: string;
  let milestoneDecide: { decide: ReturnType<typeof vi.fn> };
  let milestoneReview: Partial<MilestoneReview> | null;
  let now: Date;
  const page = () =>
    new SystemReviewsPage(
      store,
      tracker,
      tickets,
      { get: () => Promise.resolve(milestoneReview as MilestoneReview | null) },
      milestoneDecide as never,
      () => now,
    );

  beforeEach(async () => {
    now = NOW;
    store = new InMemorySystemReviewStore();
    tracker = new InMemoryWorkTracker(() => NOW);
    tickets = new TicketService(tracker, null, null, () => NOW);
    projectId = (await tracker.createProject({ name: "Proj", key: "P", repos: ["o/r"] })).id;
    await store.put(security({ projectId }));
    milestoneDecide = { decide: vi.fn() };
    milestoneReview = null;
  });

  it("GivenAProject_WhenRead_ThenItsPage_AndAllKeepsReadableProjectsOnly", async () => {
    expect((await page().project(projectId)).types[1]?.latest?.id).toBe("security-o-r-7");
    await expect(page().project("nope")).rejects.toThrow(/no project/);
    const other = await tracker.createProject({ name: "Other", key: "O" });
    const all = await page().all((id) => Promise.resolve(id !== other.id));
    expect(all.map((p) => p.projectKey)).toEqual(["P"]);
  });

  it("GivenASecurityFinding_WhenTicketed_ThenATicketInIdeasWithTheMarkerAndTheKeyOnTheFinding", async () => {
    const { run, ticket } = await page().decide(
      projectId,
      "security-o-r-7",
      "R1",
      { decision: "ticket" },
      OWNER,
    );
    expect(ticket?.title).toBe("Security review: Broad token");
    expect(ticket?.body).toContain(systemFindingMarker("security-o-r-7", "R1"));
    expect(ticket?.body).toContain("https://github.com/o/r/pull/7");
    expect(run.findings[0]).toMatchObject({ status: "ticketed", ticketKey: ticket?.key });
    await expect(
      page().decide(projectId, "security-o-r-7", "R1", { decision: "ticket" }, OWNER),
    ).rejects.toThrow(/already ticketed/);
  });

  it("GivenASecurityFinding_WhenDismissed_ThenStoredWithTheReason_AndAReasonIsRequired", async () => {
    await expect(
      page().decide(projectId, "security-o-r-7", "R2", { decision: "dismiss" }, OWNER),
    ).rejects.toThrow();
    const { run, ticket } = await page().decide(
      projectId,
      "security-o-r-7",
      "R2",
      { decision: "dismiss", reason: "No secrets in names." },
      OWNER,
    );
    expect(ticket).toBeNull();
    expect(run.findings[1]).toMatchObject({ status: "dismissed", reason: "No secrets in names." });
  });

  it("GivenAnUnknownFindingOrANonOwner_WhenDecided_ThenRefused", async () => {
    await expect(
      page().decide(projectId, "security-o-r-7", "R9", { decision: "ticket" }, OWNER),
    ).rejects.toThrow(/no finding R9/);
    await expect(
      page().decide(projectId, "security-o-r-7", "R1", { decision: "ticket" }, "agent:run-1"),
    ).rejects.toThrow();
  });

  it("GivenTicketCreationFails_WhenTicketed_ThenTheClaimIsReleased", async () => {
    vi.spyOn(tickets, "create").mockRejectedValueOnce(new Error("tracker down"));
    await expect(
      page().decide(projectId, "security-o-r-7", "R1", { decision: "ticket" }, OWNER),
    ).rejects.toThrow("tracker down");
    expect((await store.get(projectId, "security-o-r-7"))?.findings[0]?.status).toBe("open");
  });

  it("GivenAStaleClaimWhoseTicketWasMade_WhenDecidedAgain_ThenTheTicketIsReused", async () => {
    const made = await tickets.create(
      projectId,
      { title: "x", body: `made ${systemFindingMarker("security-o-r-7", "R1")}` },
      OWNER,
    );
    await store.update(projectId, "security-o-r-7", (r) =>
      r
        ? {
            ...r,
            findings: r.findings.map((f) =>
              f.id === "R1"
                ? {
                    ...f,
                    status: "ticketed" as const,
                    ticketKey: null,
                    decidedAt: NOW.toISOString(),
                  }
                : f,
            ),
          }
        : null,
    );
    await expect(
      page().decide(projectId, "security-o-r-7", "R1", { decision: "ticket" }, OWNER),
    ).rejects.toThrow(/already ticketed/);
    now = new Date(NOW.getTime() + FINDING_CLAIM_STALE_MS + 1000);
    const { ticket } = await page().decide(
      projectId,
      "security-o-r-7",
      "R1",
      { decision: "ticket" },
      OWNER,
    );
    expect(ticket?.key).toBe(made.key);
  });

  it("GivenAMilestoneFinding_WhenDecided_ThenItGoesThroughItsMilestoneReview", async () => {
    await store.put(milestoneRun({ projectId }));
    milestoneReview = { outputRunId: "run1" };
    milestoneDecide.decide.mockResolvedValue({ review: {}, ticket: null });
    const { run } = await page().decide(
      projectId,
      "milestone-m1-run1-architecture",
      "architecture-1",
      { decision: "dismiss", reason: "Planned." },
      OWNER,
    );
    expect(milestoneDecide.decide).toHaveBeenCalledWith(
      projectId,
      "m1",
      "architecture-1",
      { decision: "dismiss", reason: "Planned." },
      OWNER,
    );
    expect(run.id).toBe("milestone-m1-run1-architecture");
  });

  it("GivenANewerMilestoneReview_WhenAnOlderRunsFindingIsDecided_ThenRefused", async () => {
    await store.put(milestoneRun({ projectId }));
    milestoneReview = { outputRunId: "run2" };
    await expect(
      page().decide(
        projectId,
        "milestone-m1-run1-architecture",
        "architecture-1",
        { decision: "ticket" },
        OWNER,
      ),
    ).rejects.toThrow(/newer review/);
    expect(milestoneDecide.decide).not.toHaveBeenCalled();
  });
});

describe("projectSystemReviews trends (AI-592)", () => {
  it("GivenTwoSecurityRunsAndOneArchitectureRun_WhenRead_ThenOnlySecurityHasATrend", () => {
    const page = projectSystemReviews(
      project(),
      [security(), security({ id: "security-o-r-6", ranAt: daysAgo(10) }), milestoneRun()],
      NOW.getTime(),
    );
    const byType = Object.fromEntries(page.types.map((t) => [t.type, t]));
    expect(byType.security?.runCount).toBe(2);
    expect(byType.security?.trend?.weeks).toHaveLength(12);
    expect(byType.architecture?.runCount).toBe(1);
    expect(byType.architecture?.trend).toBeNull();
    expect(byType.design?.trend).toBeNull();
  });
});
