import {
  InMemoryReleaseNoteStore,
  InMemorySystemReviewStore,
  InMemorySystemReviewSummaryStore,
  ReleaseNote,
  type Project,
  type SpendLedger,
  type SpendTotals,
  type SystemReviewRun,
  type WeeklyReviewType,
} from "@andy/contracts";
import { systemReviewRun, systemReviewSummary } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import {
  SystemReviewSummaryService,
  resolveSummary,
  type SummaryTurnOutcome,
  type SummaryWriter,
} from "./system-review-summary";
import {
  summaryCostLine,
  summaryGrowthLines,
  summaryNotes,
  weekCost,
} from "./system-review-summary-growth";

// AI-1361: the weekly summary says what the product and its architecture gained, and the cost.

const NOW = new Date("2026-12-09T12:00:00.000Z"); // a Wednesday; its week is 2026-12-07
const WEEK = "2026-12-07";

const note = (
  pr: number,
  over: Partial<ReleaseNote> = {},
  mergedAt = "2026-12-08T10:00:00.000Z",
): ReleaseNote =>
  ReleaseNote.parse({
    id: `pr-${pr}`,
    projectId: "p1",
    prNumber: pr,
    prUrl: `https://github.com/o/r/pull/${pr}`,
    prTitle: `PR ${pr}`,
    ticketKey: `P-${pr}`,
    ticketTitle: null,
    risk: null,
    mergedAt,
    mergedBy: null,
    source: "note",
    whatChanged: `Change ${pr}`,
    howItWorks: null,
    needsYou: null,
    links: [],
    recordedAt: mergedAt,
    ...over,
  });

const productNote = (pr: number) =>
  note(pr, {
    links: [
      {
        kind: "feature",
        path: "docs/features/x.md",
        url: "https://github.com/o/r/blob/main/docs/features/x.md",
      },
    ],
  });
const techNote = (pr: number) =>
  note(pr, {
    links: [
      {
        kind: "architecture",
        path: "docs/architecture/y.md",
        url: "https://github.com/o/r/blob/main/docs/architecture/y.md",
      },
    ],
  });

describe("summaryNotes", () => {
  it("GivenTheWeeksMerges_WhenBuilt_ThenEachHasARefAndItsGroup", () => {
    const { data, refs } = summaryNotes([productNote(1), techNote(2), note(3)]);
    expect(data.map((d) => [d.ref, d.group])).toEqual([
      ["N1", "product"],
      ["N2", "tech"],
      ["N3", "other"],
    ]);
    expect(refs.get("N2")).toEqual({
      prNumber: 2,
      prUrl: "https://github.com/o/r/pull/2",
      ticketKey: "P-2",
    });
  });

  it("GivenMoreMergesThanTheCap_WhenBuilt_ThenOnlyTheNewestSixtyAndLongTextCut", () => {
    const many = Array.from({ length: 70 }, (_, i) =>
      note(i + 1, { whatChanged: "x".repeat(400) }),
    );
    const { data, refs } = summaryNotes(many);
    expect(data).toHaveLength(60);
    expect(refs.size).toBe(60);
    expect(String(data[0]?.whatChanged).length).toBeLessThanOrEqual(240);
  });
});

describe("resolveSummary growth lines", () => {
  const base = {
    health: "good",
    headline: "All clear.",
    overview: "Nothing open.",
    changed: [],
    risks: [],
    nextTickets: [],
  };

  it("GivenRefs_WhenResolved_ThenLinkedToTheWeeksPrsAndUnknownOrRepeatedDropped", () => {
    const { refs } = summaryNotes([productNote(7), techNote(8)]);
    const out = resolveSummary(
      {
        ...base,
        product: [{ text: "You can export a board.", refs: ["N1", "N1", "N9"] }],
        architecture: [{ text: "Exports run as a job; see https://evil.example/x", refs: ["N2"] }],
      },
      new Map(),
      "p1",
      refs,
    );
    if ("problem" in out) throw new Error(out.problem);
    expect(out.fields.product).toEqual([
      {
        text: "You can export a board.",
        links: [{ prNumber: 7, href: "https://github.com/o/r/pull/7", ticketKey: "P-7" }],
      },
    ]);
    expect(out.fields.architecture[0]?.text).toBe("Exports run as a job; see [link removed]");
    expect(out.fields.architecture[0]?.links.map((l) => l.prNumber)).toEqual([8]);
  });

  it("GivenAnOutputWithoutGrowthLines_WhenResolved_ThenBothEmpty", () => {
    const out = resolveSummary(base, new Map(), "p1");
    if ("problem" in out) throw new Error(out.problem);
    expect(out.fields.product).toEqual([]);
    expect(out.fields.architecture).toEqual([]);
  });
});

describe("weekCost and the plain lines", () => {
  const ledger = (
    perDay: number,
    month: number,
  ): Pick<SpendLedger, "totals"> & { days: string[] } => {
    const days: string[] = [];
    return {
      days,
      totals: async (_scope, at): Promise<SpendTotals> => {
        days.push(at.slice(0, 10));
        return {
          day: at.slice(0, 10),
          dayMicroUsd: perDay,
          month: at.slice(0, 7),
          monthMicroUsd: month,
        };
      },
    };
  };

  it("GivenAWednesday_WhenCosted_ThenMondayToTodayIsSummedAndTheMonthRead", async () => {
    const spend = ledger(100_000, 900_000);
    const cost = await weekCost(spend, "p1", WEEK, NOW);
    expect(cost).toEqual({ weekMicroUsd: 300_000, month: "2026-12", monthMicroUsd: 900_000 });
    expect(spend.days).toEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-09"]);
  });

  it("GivenGrowthAndCost_WhenRendered_ThenSectionsWithPrsThenTheCost", () => {
    const s = systemReviewSummary({
      product: [
        {
          text: "You can export a board.",
          links: [{ prNumber: 7, href: "https://github.com/o/r/pull/7", ticketKey: "P-7" }],
        },
      ],
      architecture: [{ text: "Exports run as a job.", links: [] }],
      cost: { weekMicroUsd: 4_000, month: "2026-12", monthMicroUsd: 1_230_000 },
    });
    expect(summaryGrowthLines(s)).toEqual([
      "What you can do now",
      "- You can export a board. (PR #7)",
      "How it's built",
      "- Exports run as a job.",
      "Model calls: under $0.01 this week so far, $1.23 in 2026-12 so far",
    ]);
  });

  it("GivenNoGrowthLines_WhenRendered_ThenNothingAndNoCostLineWithoutCost", () => {
    expect(summaryGrowthLines(systemReviewSummary())).toEqual([]);
    expect(summaryCostLine(systemReviewSummary())).toBeNull();
  });
});

describe("SystemReviewSummaryService with merges and spend", () => {
  const project = () =>
    ({
      id: "p1",
      key: "P",
      name: "Proj",
      repos: ["o/r"],
      enabled: true,
      paused: false,
      systemReviews: { architecture: true, design: true, product: true, audit: true },
    }) as Project;

  const weekly = (type: WeeklyReviewType): SystemReviewRun =>
    systemReviewRun({
      id: `weekly-${type}-${WEEK}`,
      type,
      ranAt: "2026-12-08T00:00:00.000Z",
      verdict: "pass",
      summary: `The ${type} review.`,
      source: { kind: "weekly_review", week: WEEK, runId: `r-${type}` },
      coverage: [],
      findings: [],
      severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
      findingsTotal: 0,
    });

  async function setup(spend: Pick<SpendLedger, "totals"> | null) {
    const reviews = new InMemorySystemReviewStore();
    for (const t of ["architecture", "design", "product", "audit"] as const)
      await reviews.put(weekly(t));
    const notes = new InMemoryReleaseNoteStore();
    await notes.put(productNote(7));
    await notes.put(note(5, {}, "2026-12-01T10:00:00.000Z")); // last week: not read
    const summaries = new InMemorySystemReviewSummaryStore();
    const turn = vi.fn<SummaryWriter["turn"]>(async (): Promise<SummaryTurnOutcome> => ({
      kind: "done",
      runId: "run-9",
      cutOff: false,
      toolInput: {
        health: "good",
        headline: "All clear.",
        overview: "Nothing open.",
        changed: [],
        risks: [],
        nextTickets: [],
        product: [{ text: "You can export a board.", refs: ["N1"] }],
        architecture: [],
      },
    }));
    const service = new SystemReviewSummaryService({
      tracker: { listProjects: async () => [project()] },
      reviews,
      summaries,
      runs: { listActive: async () => [] },
      notes,
      spend,
      writer: { status: async () => ({ on: true }), turn },
      now: () => NOW,
    });
    return { service, summaries, turn };
  }

  it("GivenTheWeeksMergesAndSpend_WhenWritten_ThenLinesLinkedAndCostStored", async () => {
    const spend: Pick<SpendLedger, "totals"> = {
      totals: async (_s, at) => ({
        day: at.slice(0, 10),
        dayMicroUsd: 50_000,
        month: at.slice(0, 7),
        monthMicroUsd: 700_000,
      }),
    };
    const { service, summaries, turn } = await setup(spend);
    expect(await service.pass()).toEqual([{ projectId: "p1", outcome: "written" }]);
    const content = turn.mock.calls[0]?.[0].messages[0]?.content ?? "";
    expect(content).toContain('"ref":"N1"');
    expect(content).not.toContain("PR 5");
    const stored = await summaries.get("p1", WEEK);
    expect(stored?.product[0]?.links.map((l) => l.prNumber)).toEqual([7]);
    expect(stored?.notes).toEqual({ read: 1, total: 1, complete: true });
    expect(stored?.cost).toEqual({
      weekMicroUsd: 150_000,
      month: "2026-12",
      monthMicroUsd: 700_000,
    });
  });

  it("GivenASpendLedgerThatFails_WhenWritten_ThenTheSummaryIsStillWrittenWithNoCost", async () => {
    const { service, summaries } = await setup({
      totals: async () => {
        throw new Error("ledger down");
      },
    });
    expect(await service.pass()).toEqual([{ projectId: "p1", outcome: "written" }]);
    expect((await summaries.get("p1", WEEK))?.cost).toBeNull();
  });
});

describe("growth links scheme", () => {
  it("GivenANoteWhosePrUrlIsNotHttps_WhenResolved_ThenItIsNotLinked", () => {
    const { refs } = summaryNotes([note(9, { prUrl: "http://github.com/o/r/pull/9" })]);
    const out = resolveSummary(
      {
        health: "good",
        headline: "h",
        overview: "o",
        changed: [],
        risks: [],
        nextTickets: [],
        product: [{ text: "x", refs: ["N1"] }],
      },
      new Map(),
      "p1",
      refs,
    );
    if ("problem" in out) throw new Error(out.problem);
    expect(out.fields.product[0]?.links).toEqual([]);
  });
});
