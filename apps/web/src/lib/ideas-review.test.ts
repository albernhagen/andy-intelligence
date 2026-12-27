import { describe, expect, it } from "vitest";
import type { BoardTicket } from "@andy/contracts";
import {
  acceptPlan,
  ageText,
  filterByRecommendation,
  ideaGroups,
  gistOf,
  ideaRows,
  loadKept,
  nextAfter,
  parseIdeaSort,
  recommendationsFor,
  saveKept,
} from "./ideas-review";

const t = (over: Partial<BoardTicket>): BoardTicket =>
  ({
    id: over.key ?? "x",
    key: "AI-1",
    title: "T",
    body: "",
    stage: "backlog",
    upNextRank: null,
    archived: false,
    type: "feature",
    parentId: null,
    createdAt: "2026-12-01T00:00:00Z",
    ...over,
  }) as BoardTicket;

const none = new Set<string>();

describe("ideas review (AI-1081)", () => {
  it("GivenMixedTickets_WhenListed_ThenOnlyIdeasNewestFirstWithEpicAndGist", () => {
    const epic = t({ id: "e", key: "AI-9", type: "epic", title: "Speed" });
    const rows = ideaRows(
      [
        epic,
        t({
          id: "a",
          key: "AI-1",
          createdAt: "2026-12-01T00:00:00Z",
          parentId: "e",
          body: "## Why\nok",
        }),
        t({ id: "b", key: "AI-2", createdAt: "2026-12-05T00:00:00Z" }),
        t({ id: "c", key: "AI-3", upNextRank: "a" }),
        t({ id: "d", key: "AI-4", stage: "ready" }),
        t({ id: "f", key: "AI-5", archived: true }),
      ],
      { kept: none, hidden: none, sort: "newest", q: "" },
    );
    expect(rows.toReview.map((r) => r.ticket.key)).toEqual(["AI-2", "AI-1"]);
    expect(rows.toReview[1]!.epic).toEqual({ key: "AI-9", title: "Speed" });
    expect(rows.toReview[1]!.gist).toBe("Why");
    expect(rows.total).toBe(2);
  });

  it("GivenKeptHiddenAndAFilter_WhenListed_ThenKeptSplitHiddenGoneAndFilterByEpicTitle", () => {
    const epic = t({ id: "e", key: "AI-9", type: "epic", title: "Speed" });
    const tickets = [
      epic,
      t({ id: "a", key: "AI-1", parentId: "e" }),
      t({ id: "b", key: "AI-2" }),
      t({ id: "c", key: "AI-3" }),
    ];
    const rows = ideaRows(tickets, {
      kept: new Set(["b"]),
      hidden: new Set(["c"]),
      sort: "oldest",
      q: "",
    });
    expect(rows.toReview.map((r) => r.ticket.id)).toEqual(["a"]);
    expect(rows.kept.map((r) => r.ticket.id)).toEqual(["b"]);
    expect(
      ideaRows(tickets, { kept: none, hidden: none, sort: "epic", q: "SPEED" }).toReview,
    ).toHaveLength(1);
  });

  it("GivenByEpic_WhenSorted_ThenEpicIdeasFirstGroupedByTitle", () => {
    const tickets = [
      t({ id: "z", key: "AI-8", type: "epic", title: "Zed" }),
      t({ id: "y", key: "AI-9", type: "epic", title: "Abe" }),
      t({ id: "n", key: "AI-1" }),
      t({ id: "a", key: "AI-2", parentId: "z" }),
      t({ id: "b", key: "AI-3", parentId: "y" }),
    ];
    const rows = ideaRows(tickets, { kept: none, hidden: none, sort: "epic", q: "" });
    expect(rows.toReview.map((r) => r.ticket.key)).toEqual(["AI-3", "AI-2", "AI-1"]);
  });

  it("GivenOrder_WhenRowsLeave_ThenFocusGoesToTheNextElseThePrevious", () => {
    expect(nextAfter(["a", "b", "c"], ["b"])).toBe("c");
    expect(nextAfter(["a", "b", "c"], ["c"])).toBe("b");
    expect(nextAfter(["a", "b", "c"], ["a", "c"])).toBe("b");
    expect(nextAfter(["a"], ["a"])).toBeNull();
    expect(nextAfter(["a"], ["q"])).toBeNull();
  });

  it("GivenOddInput_WhenParsedOrFormatted_ThenSafeDefaults", () => {
    expect(parseIdeaSort("epic")).toBe("epic");
    expect(parseIdeaSort("bogus")).toBe("newest");
    expect(gistOf("\n\n- " + "x".repeat(300))).toHaveLength(200);
    expect(gistOf("")).toBe("");
    const now = Date.parse("2026-12-21T00:00:00Z");
    expect(ageText("2026-12-20T12:00:00Z", now)).toBe("Today");
    expect(ageText("2026-12-20T00:00:00Z", now)).toBe("1 day");
    expect(ageText("2026-12-01T00:00:00Z", now)).toBe("20 days");
    expect(ageText("2026-06-01T00:00:00Z", now)).toBe("6 months");
  });

  it("GivenStorage_WhenKeptSavedAndLoaded_ThenOnlyStillIdeasKeptAndBadValuesAreNone", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    saveKept("ai", new Set(["a", "gone"]), new Set(["a"]), storage);
    expect([...loadKept("ai", storage)]).toEqual(["a"]);
    store.set("andy.ideas.kept.ai", "{not json");
    expect(loadKept("ai", storage).size).toBe(0);
    saveKept("ai", new Set(["a"]), null, {
      setItem: () => {
        throw new Error("full");
      },
    });
  });

  it("GivenMilestonesAndEpics_WhenGrouped_ThenMilestoneOrderAndEachHeaderHoldsItsIdeas", () => {
    const tickets = [
      t({ id: "e1", key: "AI-8", type: "epic", title: "Zed", milestoneId: "m1" }),
      t({ id: "e2", key: "AI-9", type: "epic", title: "Abe", milestoneId: "m2" }),
      t({ id: "a", key: "AI-1", parentId: "e2" }),
      t({ id: "b", key: "AI-2", parentId: "e1" }),
      t({ id: "c", key: "AI-3", parentId: "e1" }),
      t({ id: "n", key: "AI-4" }),
    ];
    const milestones = [
      { id: "m2", name: "M2", order: 2 },
      { id: "m1", name: "M1", order: 1 },
    ];
    const rows = ideaRows(tickets, { kept: none, hidden: none, sort: "epic", q: "", milestones });
    expect(rows.toReview.map((r) => r.ticket.key)).toEqual(["AI-2", "AI-3", "AI-1", "AI-4"]);
    const headers = ideaGroups(rows.toReview);
    const first = headers.get("b")!;
    expect(first.map((g) => [g.label, g.ids])).toEqual([
      ["M1", ["b", "c"]],
      ["AI-8: Zed", ["b", "c"]],
    ]);
    expect(headers.has("c")).toBe(false);
    expect(headers.get("n")!.map((g) => g.label)).toEqual([null, null]);
  });
});

describe("ideas review recommendations (AI-1292)", () => {
  const rec = (ticketId: string, move: "up_next" | "keep" | "drop") => ({
    ticketId,
    key: ticketId.toUpperCase(),
    move,
    reason: `why ${ticketId}`,
  });
  const review = { recommendations: [rec("a", "up_next"), rec("b", "drop"), rec("gone", "keep")] };

  it("GivenATicketThatLeftIdeas_WhenMatched_ThenItsRecommendationIsDroppedAndCountsFollow", () => {
    const { byId, counts } = recommendationsFor(review, new Set(["a", "b", "c"]));
    expect([...byId.keys()]).toEqual(["a", "b"]);
    expect(counts).toEqual({ up_next: 1, keep: 0, drop: 1 });
  });

  it("GivenNoReview_WhenMatched_ThenNothing", () => {
    expect(recommendationsFor(null, new Set(["a"])).byId.size).toBe(0);
  });

  it("GivenAFilter_WhenRowsFiltered_ThenOnlyThatMoveStaysAndAllKeepsEvery", () => {
    const rows = ideaRows([t({ id: "a" }), t({ id: "b" }), t({ id: "c" })], {
      kept: none,
      hidden: none,
      sort: "newest",
      q: "",
    }).toReview;
    const { byId } = recommendationsFor(review, new Set(["a", "b", "c"]));
    expect(filterByRecommendation(rows, byId, "drop").map((r) => r.ticket.id)).toEqual(["b"]);
    expect(filterByRecommendation(rows, byId, "all")).toHaveLength(3);
    expect(acceptPlan(rows, byId)).toEqual({ up_next: ["a"], keep: [], drop: ["b"] });
  });
});
