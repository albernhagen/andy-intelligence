import { describe, expect, it } from "vitest";
import type {
  Project,
  CriticalBlocker,
  DependencyAlertGroup,
  DependencyAlertProblem,
  NeedsYouCause,
  Question,
  SystemReviewAlert,
  Ticket,
  WaitingEpicBreakdown,
  WaitingMerge,
} from "@andy/contracts";
import {
  CHECK_LINE,
  inboxCards,
  inboxDecisionRows,
  MAIN_FIX_PREFIX,
  needsYouDecisions,
  type DecisionRow,
  type NeedsYou,
} from "@andy/domain";
import { entryKey, entryTitle, inboxEntries } from "./inbox-entry";

/*
 * AI-1052: the server builds the inbox's rows again for the daily email and MCP `list_needs_me`
 * (`inboxDecisionRows`). The email links each decision as `/all/inbox?item=<row id>`, so the ids,
 * groups and order must match the page's own (`inboxEntries`). One fixture feeds both.
 */

const AT = "2026-12-14T00:00:00.000Z";
const reason = (cause: NeedsYouCause, at = AT): Ticket["needsYouReason"] => ({
  kind: "system",
  cause,
  note: "",
  at,
});
const flagged = (id: string, over: Partial<Ticket> = {}) =>
  ({
    id,
    projectId: "ai",
    key: id.toUpperCase(),
    title: `Title ${id}`,
    stage: "in_progress",
    rank: id,
    archived: false,
    needsAttention: true,
    blockedBy: [],
    needsYouReason: reason("todo"),
    ...over,
  }) as Ticket;
const question = (id: string, ticketId: string, createdAt: string, over: Partial<Question> = {}) =>
  ({
    id,
    projectId: "ai",
    ticketId,
    text: `Question ${id}`,
    status: "open",
    urgency: "normal",
    createdAt,
    options: [],
    ...over,
  }) as unknown as Question;
/** A question whose recommendation is one of its options: Take recommended answers it. */
const recommended = (id: string, ticketId: string, createdAt: string) =>
  question(id, ticketId, createdAt, {
    options: ["A", "B"],
    recommendation: { answer: "A", reason: "Simplest." },
  });
const blocker = (id: string, cause: CriticalBlocker["cause"], since = AT): CriticalBlocker => ({
  id,
  cause,
  projectId: null,
  title: `Blocked ${id}`,
  why: "why",
  detail: null,
  href: "/x",
  linkLabel: "Open",
  since,
});
const merge = (n: number, title: string) =>
  ({
    projectId: "ai",
    ticketKey: `AI-${n}`,
    ticketTitle: title,
    prNumber: n,
    prUrl: `https://github.com/a/b/pull/${n}`,
  }) as WaitingMerge;

const inbox: NeedsYou = {
  questions: [
    question("q1", "a", "2026-12-02T00:00:00.000Z"),
    recommended("q2", "r", "2026-12-02T01:00:00.000Z"),
    recommended("q3", "s", "2026-12-02T02:00:00.000Z"),
  ],
  tickets: [
    flagged("a", { needsYouReason: null }),
    flagged("t", { needsYouReason: reason("not_ready", "2026-12-03") }),
    flagged("u", { needsYouReason: reason("not_ready", "2026-12-04") }),
    flagged("h", { needsYouReason: reason("merge_hold", "2026-12-05") }),
    flagged("e", { type: "epic", needsYouReason: reason("todo", "2026-12-01") }),
    flagged("d", { stage: "done" }),
    // AI-1053: a backlog ticket whose question Take recommended answers, and a stale one.
    flagged("r", {
      stage: "backlog",
      body: "Why.",
      acceptanceCriteria: [],
      needsYouReason: reason("questions"),
    }),
    flagged("s", {
      stage: "backlog",
      body: "Why.",
      acceptanceCriteria: [],
      archived: true,
      needsYouReason: reason("questions"),
    }),
  ],
};
const blockers = [
  blocker("quota_paused", "quota_paused", "2026-12-06"),
  blocker("main_red:a/b", "main_red"),
];
const merges = [merge(1, "Ship it"), merge(2, `${MAIN_FIX_PREFIX}checks`)];
const breakdowns = [
  { projectId: "ai", epicId: "e", epicKey: "E", epicTitle: "Epic" } as WaitingEpicBreakdown,
];
const alertGroups = [
  {
    id: "g1",
    projectId: "ai",
    repo: "a/b",
    packageName: "x",
    severity: "critical",
    count: 2,
    numbers: [],
  } as unknown as DependencyAlertGroup,
];
const alertProblems = [
  { projectId: "ai", repo: "a/b", source: "image-scan", headline: "h" } as DependencyAlertProblem,
  { projectId: "ai", repo: "c/d", source: "dependabot", headline: "h" } as DependencyAlertProblem,
];
const reviews = [
  {
    id: "review:ai:security:stale",
    kind: "stale",
    projectId: "ai",
    projectKey: "AI",
    headline: "h",
    since: "2026-12-07",
  } as SystemReviewAlert,
];

/** What ranks and links a row; labels and titles are worded per screen. */
const shape = ({ label: _l, title: _t, ...r }: DecisionRow) => r;

describe("inbox rows: page and server (AI-1052)", () => {
  const page = inboxEntries({
    blockers,
    merges,
    breakdowns,
    security: { alerts: [], groups: alertGroups, problems: alertProblems },
    reviews,
    cards: inboxCards(inbox),
    projects: [],
  });
  const pageRows = inboxDecisionRows({
    inbox,
    blockers,
    merges,
    breakdowns,
    alertGroups,
    alertProblems,
    reviews,
    labels: new Map(page.map((e) => [e.id, { label: entryKey(e), title: entryTitle(e) }])),
  });
  const server = inboxDecisionRows({
    inbox,
    blockers,
    merges,
    breakdowns,
    alertGroups,
    alertProblems,
    reviews,
  });

  it("GivenOneFixture_WhenBothBuildTheRows_ThenTheSameIdsGroupsAndOrder", () => {
    expect(server.map(shape)).toEqual(pageRows.map(shape));
    // Every kind of row is in the fixture, so a new id format on either side fails here.
    expect(pageRows.map((r) => r.id)).toEqual(
      expect.arrayContaining([
        "quota_paused",
        "https://github.com/a/b/pull/2",
        "e",
        "alerts:g1",
        "alert-problem:image:ai:a/b",
        "alert-problem:ai:c/d",
        "review:ai:security:stale",
        "d",
      ]),
    );
  });

  it("GivenARecommendedQuestionAndAStaleCard_WhenBothBuildTheRows_ThenOnlyTheLiveCardCountsItOnBothSides", () => {
    for (const rows of [pageRows, server]) {
      expect(rows.find((r) => r.id === "r")).toMatchObject({
        recommended: 1,
        allRecommended: true,
      });
      const stale = rows.find((r) => r.id === "s");
      expect(stale).toMatchObject({ group: "stale" });
      expect(stale).not.toHaveProperty("recommended");
      expect(stale).not.toHaveProperty("allRecommended");
    }
  });

  it("GivenOneFixture_WhenBothAreRanked_ThenTheSameDecisionsInTheSameOrder", () => {
    const ids = (rows: DecisionRow[]) =>
      needsYouDecisions(rows).shown.map((d) => [d.id, d.rows.map((r) => r.id)]);
    expect(ids(server)).toEqual(ids(pageRows));
  });

  it("GivenAProjectsHandChecks_WhenListed_ThenOneRowIsNamedForTheProject", () => {
    const tickets = [flagged("a1", { body: CHECK_LINE }), flagged("a2", { body: CHECK_LINE })];
    const entries = inboxEntries({
      blockers: [],
      merges: [],
      breakdowns: [],
      security: { alerts: [], groups: [], problems: [] },
      reviews: [],
      cards: inboxCards({ questions: [], tickets }),
      projects: [{ id: "ai", name: "Andy Intelligence" }] as Project[],
    });
    expect(entries.map((e) => [e.id, entryKey(e), entryTitle(e)])).toEqual([
      ["a1", "Andy Intelligence", "2 things to try"],
    ]);
  });

  it("GivenOneRolloutInTwoProjects_WhenListed_ThenOneRowNamesBothAndNeedsJudgement", () => {
    const settings = "Platform GitHub settings not applied";
    const inbox: NeedsYou = {
      questions: [],
      tickets: [
        flagged("ops1", { projectId: "ops", title: settings }),
        flagged("medi1", { projectId: "medi", title: settings }),
      ],
    };
    const entries = inboxEntries({
      blockers: [],
      merges: [],
      breakdowns: [],
      security: { alerts: [], groups: [], problems: [] },
      reviews: [],
      cards: inboxCards(inbox),
      projects: [
        { id: "ops", name: "Ops" },
        { id: "medi", name: "Medi" },
      ] as Project[],
    });
    expect(entries).toHaveLength(1);
    const [row] = entries;
    expect(entryKey(row!)).toBe("2 projects");
    expect(entryTitle(row!)).toBe(settings);
    expect(row!.kind === "ticket" && row!.projectNames).toEqual({ ops: "Ops", medi: "Medi" });
    // Settling it in one click would settle only the first project's ticket.
    const [decision] = inboxDecisionRows({
      inbox,
      blockers: [],
      merges: [],
      breakdowns: [],
      alertGroups: [],
      alertProblems: [],
      reviews: [],
      labels: new Map([[row!.id, { label: entryKey(row!), title: entryTitle(row!) }]]),
    });
    expect(decision).toMatchObject({ label: "2 projects", title: settings, cluster: null });
  });

  it("GivenTwoProjectsCards_WhenOneProjectsRowsAreBuilt_ThenTheOtherIsLeftOutButBlockersStay", () => {
    const two: NeedsYou = {
      questions: [],
      tickets: [flagged("x"), flagged("y", { projectId: "other" })],
    };
    const rows = inboxDecisionRows({
      inbox: two,
      projectId: "ai",
      blockers,
      merges: [],
      breakdowns: [],
      alertGroups: [],
      alertProblems: [],
      reviews: [],
    });
    expect(rows.map((r) => r.id)).toEqual(["quota_paused", "main_red:a/b", "x"]);
  });
});
