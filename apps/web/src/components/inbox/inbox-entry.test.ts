import { describe, expect, it } from "vitest";
import type {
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
  inboxCards,
  inboxDecisionRows,
  MAIN_FIX_PREFIX,
  needsYouDecisions,
  type DecisionRow,
  type NeedsYou,
} from "@andy/domain";
import { decisionRow, inboxEntries } from "./inbox-entry";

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
/** A question whose recommendation is one of its options: Apply recommended answers it. */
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
    // AI-1053: a backlog ticket whose question Apply recommended answers, and a stale one.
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
  }).flatMap((e) => decisionRow(e) ?? []);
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
    expect(server.map(shape)).toEqual(page.map(shape));
    // Every kind of row is in the fixture, so a new id format on either side fails here.
    expect(page.map((r) => r.id)).toEqual(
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
    for (const rows of [page, server]) {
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
    expect(ids(server)).toEqual(ids(page));
  });
});

// AI-1058: a platform rollout's tickets in several projects are one row on both sides, worded
// as the rollout, and a judgement (no routine cluster: one action would settle one ticket).
describe("a platform rollout's row", () => {
  const title = "Manual update: Move the lint config";
  const rollout: NeedsYou = {
    questions: [],
    tickets: [
      flagged("m1", { title, key: "AI-7", needsYouReason: reason("not_ready") }),
      flagged("m2", {
        title,
        key: "OPS-3",
        projectId: "ops",
        needsYouReason: reason("not_ready"),
      }),
    ],
  };
  const entries = inboxEntries({
    blockers: [],
    merges: [],
    breakdowns: [],
    security: { alerts: [], groups: [], problems: [] },
    reviews: [],
    cards: inboxCards(rollout),
    projects: [],
  });

  it("GivenTwoProjectsOnOneManualUpdate_WhenListed_ThenOneRowNamedForTheRollout", () => {
    const page = entries.flatMap((e) => decisionRow(e) ?? []);
    const server = inboxDecisionRows({
      inbox: rollout,
      blockers: [],
      merges: [],
      breakdowns: [],
      alertGroups: [],
      alertProblems: [],
      reviews: [],
    });
    expect(page).toHaveLength(1);
    expect(page[0]).toMatchObject({ id: "m1", label: "2 projects", title, cluster: null });
    expect(server.map(shape)).toEqual(page.map(shape));
  });
});
