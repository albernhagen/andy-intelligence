import { describe, expect, it } from "vitest";
import {
  TicketFields,
  type Question,
  type Run,
  type Ticket,
  type TicketEvent,
} from "@andy/contracts";
import {
  FIELD_WORDS,
  canArchive,
  firstSentence,
  describeEvent,
  groupByStage,
  linesToList,
  moveOptions,
  sortQuestions,
  timeline,
  typeLabel,
  visibleTickets,
} from "./tickets";

const ticket = (over: Partial<Ticket>) =>
  ({ id: "t", stage: "backlog", rank: "m", ...over }) as Ticket;
const event = (over: Partial<TicketEvent>) =>
  ({ kind: "created", data: {}, body: null, ...over }) as TicketEvent;
const question = (over: Partial<Question>) =>
  ({ urgency: "normal", createdAt: "2026-11-01T00:00:00.000Z", ...over }) as Question;

describe("groupByStage", () => {
  it("GivenTicketsInTwoStages_WhenGrouped_ThenEveryStageHasAColumnSortedByRank", () => {
    const groups = groupByStage([
      ticket({ id: "b", rank: "n" }),
      ticket({ id: "a", rank: "a" }),
      ticket({ id: "c", stage: "done" }),
    ]);
    expect(Object.keys(groups)).toEqual([
      "backlog",
      "ready",
      "in_progress",
      "ready_for_review",
      "verifying",
      "done",
      "cancelled",
    ]);
    expect(groups.backlog.map((t) => t.id)).toEqual(["a", "b"]);
    expect(groups.done.map((t) => t.id)).toEqual(["c"]);
    expect(groups.ready).toEqual([]);
  });
});

describe("moveOptions", () => {
  it("GivenReady_WhenListingMoves_ThenDomainMovesAreAllowedAndEveryOtherStageCanBeForced", () => {
    expect(moveOptions("ready")).toEqual({
      allowed: ["in_progress", "backlog"],
      forced: ["backlog", "in_progress", "ready_for_review", "verifying", "done"],
    });
  });

  it("GivenAProjectThatDoesNotDeploy_WhenListingMovesFromReview_ThenVerifyingIsNeitherAllowedNorForced", () => {
    const { allowed, forced } = moveOptions("ready_for_review", false);
    expect(allowed).toEqual(["done", "in_progress"]);
    expect(forced).not.toContain("verifying");
    expect(moveOptions("ready_for_review", true).forced).toContain("verifying");
  });

  it("GivenVerifying_WhenListingMoves_ThenOnlyDoneAndInProgressAreAllowed", () => {
    expect(moveOptions("verifying").allowed).toEqual(["done", "in_progress"]);
  });

  it("GivenDone_WhenListingMoves_ThenOnlyForcedMovesExist", () => {
    const { allowed, forced } = moveOptions("done");
    expect(allowed).toEqual([]);
    expect(forced).not.toContain("done");
    expect(forced).toHaveLength(5);
  });

  it("GivenCancelled_WhenListingMoves_ThenReopenToBacklogIsAllowedAndCancelledIsNeverForced", () => {
    expect(moveOptions("cancelled").allowed).toEqual(["backlog"]);
    expect(moveOptions("ready").forced).not.toContain("cancelled");
  });
});

describe("visibleTickets and canArchive", () => {
  it("GivenAnArchivedTicket_WhenTheToggleIsOffOrOn_ThenItIsHiddenOrListed", () => {
    const tickets = [ticket({ id: "a" }), ticket({ id: "b", archived: true })];
    expect(visibleTickets(tickets, false).map((t) => t.id)).toEqual(["a"]);
    expect(visibleTickets(tickets, true).map((t) => t.id)).toEqual(["a", "b"]);
  });

  it("GivenEachStage_WhenCheckingArchive_ThenOnlyDoneAndCancelledCanBeArchived", () => {
    expect(canArchive({ stage: "done" })).toBe(true);
    expect(canArchive({ stage: "cancelled" })).toBe(true);
    expect(canArchive({ stage: "ready_for_review" })).toBe(false);
  });
});

describe("linesToList", () => {
  it("GivenBlankAndPaddedLines_WhenSplit_ThenOnlyTrimmedItemsRemain", () => {
    expect(linesToList("  a \n\n b\n   ")).toEqual(["a", "b"]);
  });
});

describe("describeEvent", () => {
  it("GivenAnArchiveChange_WhenDescribed_ThenItSaysArchivedOrUnarchived", () => {
    const diff = (to: boolean) => ({ diff: { archived: { from: !to, to } } });
    expect(describeEvent(event({ kind: "fields_changed", data: diff(true) }))).toBe(
      "archived the ticket",
    );
    expect(describeEvent(event({ kind: "fields_changed", data: diff(false) }))).toBe(
      "unarchived the ticket",
    );
  });

  it("GivenAnUrgentChange_WhenDescribed_ThenItSaysMarkedOrCleared", () => {
    const diff = (to: boolean) => ({ diff: { urgent: { from: !to, to } } });
    expect(describeEvent(event({ kind: "fields_changed", data: diff(true) }))).toBe(
      "marked the ticket urgent",
    );
    expect(describeEvent(event({ kind: "fields_changed", data: diff(false) }))).toBe(
      "cleared the urgent mark",
    );
  });

  it("GivenAForcedStageChange_WhenDescribed_ThenItSaysForceMovedWithLabels", () => {
    const e = event({ kind: "stage_changed", data: { from: "backlog", to: "done", forced: true } });
    expect(describeEvent(e)).toBe("force-moved Backlog → Done");
  });

  it("GivenEveryEditableTicketField_WhenDescribed_ThenNoRawCodeNameShows", () => {
    // A field is plain when it has a word, or is one lowercase English word already.
    const fields = Object.keys(TicketFields.shape);
    expect(fields.filter((f) => !(f in FIELD_WORDS) && !/^[a-z]+$/.test(f))).toEqual([]);
    for (const f of fields.filter((x) => x !== "archived" && x !== "urgent")) {
      const line = describeEvent(event({ kind: "fields_changed", data: { diff: { [f]: {} } } }));
      expect(line).toBe(`changed ${FIELD_WORDS[f] ?? f}`);
      if (/[A-Z0-9]/.test(f)) expect(line).not.toContain(f);
    }
  });

  it("GivenAFieldsChange_WhenDescribed_ThenItListsTheChangedFields", () => {
    const e = event({ kind: "fields_changed", data: { diff: { title: {}, body: {} } } });
    expect(describeEvent(e)).toBe("changed title, body");
    expect(
      describeEvent({ ...e, data: { diff: { acceptanceCriteria: {}, postDeployCriteria: {} } } }),
    ).toBe("changed acceptance criteria, checked after deploy");
  });

  it("GivenALinkedPullRequest_WhenDescribed_ThenItNamesTheNumberAndState", () => {
    const e = event({ kind: "pr_linked", data: { number: 70, state: "merged", url: "u" } });
    expect(describeEvent(e)).toBe("linked pull request #70 (merged)");
    expect(describeEvent(event({ kind: "pr_linked", data: {} }))).toBe("linked a pull request");
  });
});

describe("sortQuestions", () => {
  it("GivenMixedUrgency_WhenSorted_ThenHighFirstThenOldestFirst", () => {
    const sorted = sortQuestions([
      question({ id: "late", createdAt: "2026-11-02T00:00:00.000Z" }),
      question({ id: "low", urgency: "low" }),
      question({ id: "early" }),
      question({ id: "urgent", urgency: "high", createdAt: "2026-11-03T00:00:00.000Z" }),
    ]);
    expect(sorted.map((q) => q.id)).toEqual(["urgent", "early", "late", "low"]);
  });
});

describe("typeLabel", () => {
  it("GivenEachType_WhenLabelled_ThenTheNewNamesAreShown", () => {
    expect(["feature", "chore", "bug", "epic"].map((t) => typeLabel(t as Ticket["type"]))).toEqual([
      "Feature",
      "Chore",
      "Bug",
      "Epic",
    ]);
  });

  it("GivenNoType_WhenLabelled_ThenNoType", () => {
    expect(typeLabel(null)).toBe("No type");
  });
});

describe("timeline", () => {
  const at = (m: number) => `2026-11-05T12:${String(m).padStart(2, "0")}:00.000Z`;
  const run = (over: Partial<Run>) =>
    ({ id: "r", createdAt: null, startedAt: null, ...over }) as Run;

  it("GivenEventsAndRuns_WhenMerged_ThenTheyAreInTimeOrderWithoutRunLinkedEvents", () => {
    const items = timeline(
      [
        event({ id: "created", createdAt: at(0) }),
        event({ id: "linked", kind: "run_linked", createdAt: at(1) }),
        event({ id: "comment", kind: "comment", createdAt: at(3) }),
      ],
      [run({ id: "r1", createdAt: at(1) }), run({ id: "r2", startedAt: at(4) })],
    );
    expect(items.map((i) => (i.kind === "run" ? i.run.id : i.event.id))).toEqual([
      "created",
      "r1",
      "comment",
      "r2",
    ]);
  });

  it("GivenARunWithNoTimestamp_WhenMerged_ThenItGoesLast", () => {
    const items = timeline([event({ id: "e", createdAt: at(9) })], [run({ id: "new" })]);
    expect(items.map((i) => i.kind)).toEqual(["event", "run"]);
  });
});

describe("firstSentence", () => {
  it("GivenABody_WhenPreviewed_ThenItsFirstSentenceShows", () => {
    expect(firstSentence("Moves the API. Then drops the binary.")).toBe("Moves the API.");
  });

  it("GivenAHeadingFirst_WhenPreviewed_ThenTheFirstParagraphShows", () => {
    expect(firstSentence("## Why\n\nNWS needs a User-Agent.\nMore.")).toBe(
      "NWS needs a User-Agent.",
    );
  });

  it("GivenAListFirst_WhenPreviewed_ThenTheMarkersAreDropped", () => {
    expect(firstSentence("- one thing\n- another")).toBe("one thing another");
  });

  it("GivenALongSentence_WhenPreviewed_ThenItIsCutWithAnEllipsis", () => {
    const out = firstSentence("a".repeat(300), 20);
    expect(out).toHaveLength(20);
    expect(out.endsWith("…")).toBe(true);
  });

  it("GivenAVersionNumber_WhenPreviewed_ThenTheDotIsNotASentenceEnd", () => {
    expect(firstSentence("Bump to 1.2 now. Later more.")).toBe("Bump to 1.2 now.");
  });
});
