import { describe, expect, it } from "vitest";
import type {
  CriticalBlocker,
  DependencyAlertGroup,
  DependencyAlertProblem,
  NeedsYouCause,
  SystemReviewAlert,
  Ticket,
  WaitingMerge,
} from "@andy/contracts";
import { waitingCounts } from "./inbox-order";
import { MAIN_FIX_PREFIX } from "./main-fixes";
import { inboxDecisionRows, inboxDecisions } from "./needs-you-decision-rows";
import { DECISIONS_SHOWN } from "./needs-you-decisions";

const AT = "2026-12-14T00:00:00.000Z";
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
    needsYouReason: { kind: "system", cause: "todo", note: "", at: AT },
    ...over,
  }) as Ticket;
const system = (cause: NeedsYouCause, at = AT): Ticket["needsYouReason"] => ({
  kind: "system",
  cause,
  note: "",
  at,
});
const blocker = (id: string, cause: CriticalBlocker["cause"]): CriticalBlocker => ({
  id,
  cause,
  projectId: null,
  title: `Blocked ${id}`,
  why: "why",
  detail: null,
  href: "/x",
  linkLabel: "Open",
  since: AT,
});
const merge = (n: number, title: string) =>
  ({
    projectId: "ai",
    ticketKey: `AI-${n}`,
    ticketTitle: title,
    prNumber: n,
    prUrl: `https://github.com/a/b/pull/${n}`,
  }) as WaitingMerge;
const empty = { blockers: [], merges: [], breakdowns: [], alertGroups: [], alertProblems: [] };

// AI-1052: the daily email and MCP `list_needs_me` lead with the inbox page's decisions.
describe("inboxDecisionRows", () => {
  it("GivenEveryKindOfRow_WhenRead_ThenTheInboxListsOrderAndIds", () => {
    const epic = flagged("e", { type: "epic", needsYouReason: system("todo", "2026-12-01") });
    const rows = inboxDecisionRows({
      inbox: {
        questions: [],
        tickets: [
          flagged("t", { needsYouReason: system("not_ready") }),
          epic,
          flagged("d", { stage: "done" }),
        ],
      },
      blockers: [blocker("quota_paused", "quota_paused")],
      // Only a merge that fixes a red main is a row; the rest are outside the Needs-you number.
      merges: [merge(1, "Ship it"), merge(2, `${MAIN_FIX_PREFIX}checks`)],
      breakdowns: [{ projectId: "ai", epicId: "e", epicKey: "E", epicTitle: "Epic" }],
      alertGroups: [
        { id: "g1", projectId: "ai", repo: "a/b", packageName: "x" } as DependencyAlertGroup,
      ],
      alertProblems: [
        { projectId: "ai", repo: "a/b", source: "image-scan" } as DependencyAlertProblem,
      ],
      reviews: [
        { id: "review:ai:security:stale", projectId: "ai", since: AT } as SystemReviewAlert,
      ],
    });
    expect(rows.map((r) => [r.id, r.group])).toEqual([
      ["quota_paused", "critical"],
      ["https://github.com/a/b/pull/2", "critical"],
      // The epic's breakdown is its row; its own card is folded in.
      ["e", "decide"],
      ["t", "decide"],
      ["alerts:g1", "security"],
      ["alert-problem:image:ai:a/b", "security"],
      ["review:ai:security:stale", "security"],
      ["d", "stale"],
    ]);
    expect(rows.find((r) => r.id === "e")).toMatchObject({ ticketId: "e", since: "2026-12-01" });
    expect(rows.find((r) => r.id === "t")?.cluster).toBe("not_ready");
    expect(rows.find((r) => r.id === "d")?.cluster).toBe("stale");
    expect(rows.filter((r) => r.halting).map((r) => r.id)).toEqual([
      "quota_paused",
      "https://github.com/a/b/pull/2",
    ]);
  });
});

describe("inboxDecisions", () => {
  it("GivenManyDecisionsAndOneBlockerPastTheCap_WhenRanked_ThenItShowsAndTheRestAreCounted", () => {
    // Judgement rows (merge holds), each its own decision, flagged oldest first.
    const tickets = Array.from({ length: DECISIONS_SHOWN + 3 }, (_, i) =>
      flagged(`t${String(i).padStart(2, "0")}`, {
        needsYouReason: system("merge_hold", `2026-12-${String(i + 1).padStart(2, "0")}`),
      }),
    );
    const late = blocker("main_red:a/b", "main_red");
    const { shown, more } = inboxDecisions({
      ...empty,
      inbox: { questions: [], tickets },
      // Flagged after every ticket: ranked last, yet shown.
      blockers: [{ ...late, since: "2026-12-30" }],
      reviews: [],
    });
    expect(shown).toHaveLength(DECISIONS_SHOWN + 1);
    expect(shown.at(-1)).toMatchObject({ id: "row:main_red:a/b", halting: true });
    expect(shown[0]!.id).toBe("row:t00");
    expect(more).toBe(3);
  });

  it("GivenTicketsWaitingBehindARow_WhenRanked_ThenThatRowLeads", () => {
    const { shown } = inboxDecisions({
      ...empty,
      inbox: {
        questions: [],
        tickets: [
          flagged("a", { needsYouReason: system("merge_hold", "2026-12-01") }),
          flagged("b", { needsYouReason: system("merge_hold", "2026-12-05") }),
        ],
      },
      reviews: [],
      waitingBehind: { b: [{ ticketId: "w", projectId: "ai" }] },
    });
    expect(shown.map((d) => d.id)).toEqual(["row:b", "row:a"]);
  });

  it("GivenCountedClusters_WhenRanked_ThenEachIsADecisionWithNoRows", () => {
    const counts = waitingCounts(
      { questions: [], tickets: [] },
      { configProposals: [{ projectId: "ai" }, { projectId: "ai" }] },
    );
    const { shown } = inboxDecisions({
      ...empty,
      inbox: { questions: [], tickets: [] },
      reviews: [],
      counts,
    });
    expect(shown).toEqual([
      expect.objectContaining({ id: "config_proposals", count: 2, rows: [] }),
    ]);
  });
});
