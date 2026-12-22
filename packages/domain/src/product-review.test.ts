import {
  InMemoryCodeHost,
  InMemoryMilestoneStore,
  InMemoryReleaseNoteStore,
  InMemoryRunStore,
  InMemorySystemReviewStore,
  InMemoryWorkTracker,
  type Milestone,
  type Project,
  type ReleaseNote,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BriefService, type MergedBrief } from "./brief";
import { WEEKLY_REVIEW_KINDS, WeeklyReviewService } from "./weekly-reviews";
import {
  NO_BRIEF_REASON,
  PRODUCT_REVIEW_LIMITS,
  prepareProductReview,
  productReviewKind,
  type ProductReviewInputs,
} from "./product-review";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

describe("prepareProductReview (AI-590)", () => {
  let base: Ticket;
  const ticket = (n: number, overrides: Partial<Ticket>): Ticket => ({
    ...base,
    id: `t-${n}`,
    key: `AI-${n}`,
    title: `T${n}`,
    rank: String(n).padStart(4, "0"),
    updatedAt: daysAgo(1),
    ...overrides,
  });
  const milestone = (id: string, order: number, overrides: Partial<Milestone> = {}): Milestone => ({
    id,
    projectId: "ai",
    name: `M${order}`,
    outcome: `Outcome ${order}`,
    order,
    status: "approved",
    createdAt: daysAgo(30),
    updatedAt: daysAgo(30),
    ...overrides,
  });
  const note = (pr: number, ticketKey: string | null): ReleaseNote => ({
    id: `pr-${pr}`,
    projectId: "ai",
    prNumber: pr,
    prUrl: `https://github.com/o/r/pull/${pr}`,
    prTitle: `PR ${pr}`,
    ticketKey,
    ticketTitle: ticketKey ? `Ticket ${ticketKey}` : null,
    risk: null,
    mergedAt: daysAgo(2),
    mergedBy: null,
    mergedByMode: null,
    drift: false,
    codeLines: null,
    source: "note",
    whatChanged: "Andy sees <b>it</b>.",
    howItWorks: null,
    needsYou: null,
    links: [],
    recordedAt: daysAgo(2),
  });

  beforeEach(async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    base = await tracker.createTicket(project.id, { type: "feature", title: "x" }, "system");
  });

  const inputs = (over: Partial<ProductReviewInputs> = {}): ProductReviewInputs => ({
    brief: { text: "# Brief\n## Goals\n- Ship it" },
    milestones: [milestone("m2", 2), milestone("m1", 1)],
    tickets: [
      ticket(1, { type: "epic", parentId: null, milestoneId: "m1", title: "E1" }),
      ticket(2, { type: "epic", parentId: null, milestoneId: "m2", title: "E2" }),
      ticket(3, { type: "epic", parentId: null, milestoneId: null, title: "Loose" }),
      ticket(10, { parentId: "t-1", stage: "done", updatedAt: daysAgo(3) }),
      ticket(11, { parentId: "t-1", stage: "in_progress", updatedAt: daysAgo(20) }),
      ticket(20, { parentId: "t-2", stage: "backlog", needsAttention: true }),
      ticket(21, { parentId: "t-2", stage: "cancelled" }),
      ticket(30, { parentId: "t-3", stage: "ready" }),
      ticket(40, { parentId: null, stage: "in_progress", archived: true, updatedAt: daysAgo(40) }),
    ],
    notes: [note(7, "AI-10"), note(8, null)],
    now: NOW,
    ...over,
  });

  it("GivenNoBriefOnTheDefaultBranch_WhenPrepared_ThenNotApplicableWithTheStep", () => {
    const out = prepareProductReview(
      inputs({
        brief: { problem: "anything", noBrief: true },
      }),
    );
    expect(out).toEqual({ applicable: false, reason: NO_BRIEF_REASON });
    expect(NO_BRIEF_REASON).toMatch(/Brief page/);
  });

  it("GivenTheBriefCouldNotBeRead_WhenPrepared_ThenNotApplicableWithTheReason", () => {
    const out = prepareProductReview(inputs({ brief: { problem: "GitHub is not connected" } }));
    expect(out).toMatchObject({ applicable: false });
    expect(!out.applicable && out.reason).toMatch(
      /couldn't read the brief \(GitHub is not connected\)/,
    );
  });

  it("GivenTheRealBriefServiceAndARepoWithNoBrief_WhenPrepared_ThenNoBriefReason", async () => {
    const host = new InMemoryCodeHost([
      { fullName: "o/r", defaultBranch: "main", private: false, url: "https://github.com/o/r" },
    ]);
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "P", key: "P", repos: ["o/r"] });
    const brief = await new BriefService(tracker, host, () => NOW).merged(project.id);
    expect(prepareProductReview(inputs({ brief }))).toEqual({
      applicable: false,
      reason: NO_BRIEF_REASON,
    });
  });

  it("GivenABrief_WhenPrepared_ThenMilestonesInOrderWithEpicsAndLastShipped", () => {
    const out = prepareProductReview(inputs());
    if (!out.applicable) throw new Error("expected applicable");
    expect(out.data.window).toEqual({ from: daysAgo(7), to: NOW.toISOString() });
    expect(out.data.milestones.map((m) => m.name)).toEqual(["M1", "M2"]);
    expect(out.data.milestones[0]).toMatchObject({
      lastShippedAt: daysAgo(3),
      epics: [{ key: "AI-1", done: 1, open: 1 }],
    });
    expect(out.data.milestones[1]).toMatchObject({
      lastShippedAt: null,
      epics: [{ key: "AI-2", done: 0, open: 1 }],
    });
    expect(out.data.unplannedEpics).toEqual([{ key: "AI-3", title: "Loose", open: 1 }]);
  });

  it("GivenNotesAndIdleTickets_WhenPrepared_ThenShippedWithEpicsAndStuckOldestFirst", () => {
    const out = prepareProductReview(inputs());
    if (!out.applicable) throw new Error("expected applicable");
    expect(out.data.shipped).toEqual([
      expect.objectContaining({
        pr: 7,
        ticketKey: "AI-10",
        epicKey: "AI-1",
        title: "Ticket AI-10",
      }),
      expect.objectContaining({ pr: 8, ticketKey: null, epicKey: null, title: "PR 8" }),
    ]);
    expect(out.data.stuck).toEqual([
      expect.objectContaining({ key: "AI-11", daysIdle: 20, waitingOnAndy: false }),
      expect.objectContaining({ key: "AI-20", epicKey: "AI-2", waitingOnAndy: true }),
    ]);
    expect(out.data.stuckTotal).toBe(2);
  });

  it("GivenAWeekWithDrift_WhenPrepared_ThenDriftListsEachNoteWithPrTicketAndMergeTime", () => {
    const drifted = { ...note(9, "AI-10"), drift: true, mergedAt: daysAgo(1) };
    // Flagged as drift but it also changed a Product section: the What changed page lists it as
    // a product entry, so the review doesn't call it drift either.
    const withSection: ReleaseNote = {
      ...note(12, "AI-30"),
      drift: true,
      links: [
        { kind: "product", path: "docs/product/brief.md", url: "https://github.com/o/r/blob/x" },
      ],
    };
    const out = prepareProductReview(inputs({ notes: [drifted, withSection, note(7, "AI-10")] }));
    if (!out.applicable) throw new Error("expected applicable");
    expect(out.data.drift).toEqual([
      { pr: 9, prTitle: "PR 9", ticketKey: "AI-10", mergedAt: daysAgo(1) },
    ]);
    expect(out.data.driftTotal).toBe(1);
  });

  it("GivenAWeekWithoutDrift_WhenPrepared_ThenDriftIsEmptyWithTotalZero", () => {
    const out = prepareProductReview(inputs());
    if (!out.applicable) throw new Error("expected applicable");
    expect(out.data.drift).toEqual([]);
    expect(out.data.driftTotal).toBe(0);
  });

  it("GivenOversizedInputs_WhenPrepared_ThenListsAndTextAreCapped", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ ...note(100 + i, null), drift: true }));
    // Stored milestones are schema-capped; a hand-written document isn't, so the prompt cuts again.
    const huge = "y".repeat(5_000);
    const out = prepareProductReview(
      inputs({
        brief: { text: "x".repeat(50_000) },
        notes: many,
        milestones: [
          milestone("m1", 1, {
            outcome: huge,
            case: { serves: huge, expectedReturn: huge, cheapestTest: huge },
          }),
        ],
      }),
    );
    if (!out.applicable) throw new Error("expected applicable");
    expect(out.data.brief).toHaveLength(PRODUCT_REVIEW_LIMITS.brief);
    expect(out.data.shipped).toHaveLength(PRODUCT_REVIEW_LIMITS.notes);
    expect(out.data.shippedTotal).toBe(100);
    expect(out.data.drift).toHaveLength(PRODUCT_REVIEW_LIMITS.drift);
    expect(out.data.driftTotal).toBe(100);
    const [m] = out.data.milestones;
    expect(m?.outcome).toHaveLength(PRODUCT_REVIEW_LIMITS.milestoneText);
    expect(Object.values(m?.case ?? {}).map((v) => v.length)).toEqual(
      Array(3).fill(PRODUCT_REVIEW_LIMITS.milestoneText),
    );
  });
});

describe("productReviewKind (AI-590)", () => {
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let milestones: InMemoryMilestoneStore;
  let notes: InMemoryReleaseNoteStore;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "AI", key: "AI", repos: ["o/r"] });
    vi.spyOn(console, "log").mockImplementation(() => {});
    milestones = new InMemoryMilestoneStore();
    notes = new InMemoryReleaseNoteStore();
  });

  const kind = (brief: MergedBrief) =>
    productReviewKind({
      brief: { merged: vi.fn().mockResolvedValue(brief) },
      milestones,
      notes,
      now: () => NOW,
    });

  it("GivenABrief_WhenPrepared_ThenTheContextCarriesTheBriefAndWindow", async () => {
    const out = await kind({ text: "# Brief" }).prepare({
      project,
      repo: "o/r",
      lastRanAt: null,
      history: [],
      now: NOW,
      tracker,
    });
    expect(out).toMatchObject({
      applicable: true,
      context: { brief: "# Brief", window: { to: NOW.toISOString() }, shipped: [] },
    });
  });

  it("GivenNoBrief_WhenTheWeeklyPassRuns_ThenANotApplicableRunIsStoredAndNoTaskStarts", async () => {
    const store = new InMemorySystemReviewStore();
    const start = vi.fn();
    const service = new WeeklyReviewService({
      tracker,
      store,
      runs: new InMemoryRunStore(() => NOW),
      start,
      queue: null,
      now: () => NOW,
      kinds: {
        ...WEEKLY_REVIEW_KINDS,
        product: kind({ problem: "anything", noBrief: true }),
      },
      live: ["product"],
    });
    await service.pass();
    expect(start).not.toHaveBeenCalled();
    const [run] = await store.list(project.id, 10);
    expect(run).toMatchObject({
      type: "product",
      verdict: "not_applicable",
      summary: `Not applicable: ${NO_BRIEF_REASON}`,
    });
  });
});
