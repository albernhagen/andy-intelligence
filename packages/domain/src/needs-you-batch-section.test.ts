import {
  DO_ALL_MAX,
  DoAllCluster,
  DoAllSection,
  type DoAllPreview,
  type DoAllRow,
  type Question,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT } from "./autopilot";
import { DomainError } from "./errors";
import { MERGE_ALL_WEB_ONLY } from "./needs-you-batch-merge";
import {
  SECTION_CLUSTERS,
  INBOX_SECTIONS,
  TAKE_RECOMMENDED_INBOX_LABEL,
  TAKE_RECOMMENDED_LABEL,
  previewInbox,
  previewSection,
  runSection,
  type SectionBatch,
  type SectionTracker,
} from "./needs-you-batch-section";
import { needsYouGroupOf } from "./needs-you-group";
import { systemReasonOf } from "./needs-you-reason";
import { ROUTINE_CLUSTERS } from "./needs-you-summary";

/** AI-1222: Take recommended actions on one inbox section. */

const OWNER = "user:u1";
const AGENT = "agent:run1";
const AT = new Date("2026-12-20T12:00:00.000Z");

let n = 0;
function ticket(cause: Parameters<typeof systemReasonOf>[0], over: Partial<Ticket> = {}): Ticket {
  n += 1;
  return {
    id: `t${n}`,
    key: `AI-${n}`,
    projectId: "ai",
    title: `Thing ${n}`,
    type: "feature",
    stage: "backlog",
    archived: false,
    needsAttention: true,
    needsYouReason: systemReasonOf(cause, "Why.", AT),
    updatedAt: AT.toISOString(),
    ...over,
  } as unknown as Ticket;
}

const row = (id: string, act = true): DoAllRow => ({
  projectId: "ai",
  subject: { type: "ticket", id, title: `${id}: Row` },
  act,
  why: act ? null : "no_rule",
  text: act ? "Does it." : "Left.",
});

function fakeBatch(
  previews: Partial<Record<DoAllCluster, DoAllRow[] | Error>>,
  more: Partial<Record<DoAllCluster, number>> = {},
) {
  const batch: SectionBatch = {
    preview: vi.fn(async (_a: string, cluster: DoAllCluster): Promise<DoAllPreview> => {
      const p = previews[cluster];
      if (p instanceof Error) throw p;
      if (!p) throw new DomainError("not_acceptable", `${cluster} isn't available here`);
      return { cluster, label: "L", rows: p, more: more[cluster] ?? 0 };
    }),
    run: vi.fn(
      async (
        _a: string,
        cluster: DoAllCluster,
        projectId: string | null,
        ids: readonly string[],
      ) => {
        const p = previews[cluster];
        if (p instanceof Error) throw p;
        return {
          cluster,
          results: ids.map((id) => ({
            projectId: projectId ?? "ai",
            subject: { type: "ticket" as const, id, title: id },
            outcome: "done" as const,
            text: "Done.",
            actionId: `act-${id}`,
          })),
        };
      },
    ),
  };
  return batch;
}

function fakeTracker(tickets: Ticket[], questions: Question[] = []): SectionTracker {
  return {
    listProjects: vi.fn(async () => [{ id: "ai", paused: false }]),
    getProject: vi.fn(async (id: string) => (id === "ai" ? { id: "ai", paused: false } : null)),
    listTickets: vi.fn(async () => tickets),
    listQuestions: vi.fn(async () => questions),
  } as unknown as SectionTracker;
}

describe("SECTION_CLUSTERS", () => {
  it("GivenEveryGroup_WhenMappedToSections_ThenEachIsInExactlyOneSection", () => {
    const all = DoAllSection.options.flatMap((s) => SECTION_CLUSTERS[s]);
    expect([...all].sort()).toEqual([...DoAllCluster.options].sort());
  });

  it("GivenARoutineGroup_WhenMapped_ThenItsSectionIsWhereTheInboxListsItsRows", () => {
    for (const section of DoAllSection.options)
      for (const cluster of SECTION_CLUSTERS[section]) {
        const routine = ROUTINE_CLUSTERS.find((c) => c.id === cluster);
        if (routine) expect(routine.group).toBe(section);
      }
  });
});

describe("previewSection", () => {
  it("GivenASectionsGroups_WhenPreviewed_ThenActingRowsComeFirstEachWithItsGroup", async () => {
    const batch = fakeBatch({
      questions: [row("q1")],
      config_proposals: [row("c1", false)],
      not_ready: [row("t-a"), row("t-b", false)],
    });
    const p = await previewSection(batch, fakeTracker([]), OWNER, "decide", null);
    expect(p.cluster).toBeNull();
    expect(p.section).toBe("decide");
    expect(p.label).toBe(TAKE_RECOMMENDED_LABEL);
    expect(p.rows.map((r) => [r.subject.id, r.act, r.cluster])).toEqual([
      ["q1", true, "questions"],
      ["t-a", true, "not_ready"],
      ["c1", false, "config_proposals"],
      ["t-b", false, "not_ready"],
    ]);
  });

  it("GivenRowsInNoGroup_WhenPreviewed_ThenEachIsLeftWithWhy", async () => {
    const step = ticket("todo");
    const pr = ticket("stalled");
    const done = ticket("todo", { stage: "done" });
    const routine = ticket("verifying_stuck");
    const p = await previewSection(
      fakeBatch({ to_done: [] }),
      fakeTracker([step, pr, done, routine]),
      OWNER,
      "act",
      "ai",
    );
    expect(p.rows.map((r) => [r.subject.id, r.act, r.why])).toEqual([
      [step.id, false, "hand_step"],
      [pr.id, false, "no_recommendation"],
    ]);
    expect(p.rows[0]!.text).toBe(AUTOPILOT_ASK_TEXT.hand_step);
  });

  it("GivenOpenQuestionsWithoutARecommendation_WhenPreviewed_ThenTheTicketIsLeftForAnAnswer", async () => {
    const asked = ticket("not_ready");
    const recommended = ticket("not_ready");
    const questions = [
      { id: "q1", ticketId: asked.id, text: "Which?", options: ["a", "b"] },
      {
        id: "q2",
        ticketId: recommended.id,
        text: "Which?",
        options: ["a", "b"],
        suggestedAnswer: "a",
      },
    ] as unknown as Question[];
    const p = await previewSection(
      fakeBatch({ questions: [] }),
      fakeTracker([asked, recommended], questions),
      OWNER,
      "decide",
      null,
    );
    expect(p.rows.map((r) => [r.subject.id, r.why])).toEqual([[asked.id, "answer_needed"]]);
  });

  it("GivenARowAGroupAlreadyLists_WhenPreviewed_ThenItIsNotListedTwice", async () => {
    const step = ticket("todo");
    const p = await previewSection(
      fakeBatch({ merge: [row(step.key)] }),
      fakeTracker([ticket("merge_hold", { key: step.key, id: "other" })]),
      OWNER,
      "merge",
      null,
    );
    expect(p.rows.map((r) => r.subject.id)).toEqual([step.key]);
  });

  it("GivenMoreRowsThanTheCap_WhenPreviewed_ThenItShowsTheCapAndCountsTheRest", async () => {
    const many = Array.from({ length: DO_ALL_MAX + 5 }, (_, i) => row(`t-${i}`));
    const p = await previewSection(
      fakeBatch({ questions: many.slice(0, 15), not_ready: many.slice(15) }, { questions: 2 }),
      fakeTracker([]),
      OWNER,
      "decide",
      null,
    );
    expect(p.rows).toHaveLength(DO_ALL_MAX);
    expect(p.more).toBe(7);
  });

  it("GivenACallerWhoIsNotTheOwner_WhenPreviewed_ThenItIsRefused", async () => {
    await expect(
      previewSection(fakeBatch({ to_done: [] }), fakeTracker([ticket("todo")]), AGENT, "act", null),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("runSection", () => {
  it("GivenPreviewedIds_WhenRun_ThenEachRunsThroughItsOwnGroup", async () => {
    const batch = fakeBatch({ questions: [], not_ready: [] });
    const r = await runSection(batch, OWNER, {
      section: "decide",
      projectId: null,
      ids: ["q1", "t1"],
      via: "web",
      pins: { q1: "p" },
      clusters: { q1: "questions", t1: "not_ready" },
    });
    expect(r.section).toBe("decide");
    expect(r.results.map((x) => [x.subject.id, x.outcome])).toEqual([
      ["q1", "done"],
      ["t1", "done"],
    ]);
    expect(batch.run).toHaveBeenCalledWith(OWNER, "questions", null, ["q1"], {
      via: "web",
      pins: { q1: "p" },
    });
  });

  it("GivenAnIdWithoutAGroupOfThisSection_WhenRun_ThenItIsSkipped", async () => {
    const batch = fakeBatch({ to_done: [] });
    const r = await runSection(batch, OWNER, {
      section: "act",
      projectId: null,
      ids: ["a", "b"],
      clusters: { b: "not_ready" },
    });
    expect(r.results.map((x) => x.outcome)).toEqual(["skipped", "skipped"]);
    expect(batch.run).not.toHaveBeenCalled();
  });

  it("GivenMergesOverMcp_WhenRun_ThenNoneMerges", async () => {
    const batch = fakeBatch({ merge: [] });
    const r = await runSection(batch, OWNER, {
      section: "merge",
      projectId: null,
      ids: ["AI-1"],
      clusters: { "AI-1": "merge" },
    });
    expect(r.results).toMatchObject([{ outcome: "skipped", text: MERGE_ALL_WEB_ONLY }]);
    expect(batch.run).not.toHaveBeenCalled();
  });

  it("GivenMergesFromTheWeb_WhenRun_ThenTheMergeGroupRunsThemWithTheirPins", async () => {
    const batch = fakeBatch({ merge: [] });
    const r = await runSection(batch, OWNER, {
      section: "merge",
      projectId: "ai",
      ids: ["AI-1"],
      via: "web",
      pins: { "AI-1": "sha1" },
      clusters: { "AI-1": "merge" },
    });
    expect(r.results).toMatchObject([{ outcome: "done", subject: { id: "AI-1" } }]);
    expect(batch.run).toHaveBeenCalledWith(OWNER, "merge", "ai", ["AI-1"], {
      via: "web",
      pins: { "AI-1": "sha1" },
    });
  });

  it("GivenOneGroupFails_WhenRun_ThenItsRowsFailAndTheRestStillRun", async () => {
    const batch = fakeBatch({ questions: new Error("store down"), not_ready: [] });
    const r = await runSection(batch, OWNER, {
      section: "decide",
      projectId: null,
      ids: ["q1", "t1"],
      clusters: { q1: "questions", t1: "not_ready" },
    });
    expect(r.results.map((x) => [x.subject.id, x.outcome])).toEqual([
      ["q1", "failed"],
      ["t1", "done"],
    ]);
  });

  it("GivenARefusedCaller_WhenRun_ThenTheRunIsRefused", async () => {
    const batch = fakeBatch({ to_done: new DomainError("forbidden", "only the owner") });
    await expect(
      runSection(batch, AGENT, {
        section: "act",
        projectId: null,
        ids: ["t1"],
        clusters: { t1: "to_done" },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

/** AI-1223: Take recommended actions on the whole inbox, every section at once. */
describe("previewInbox", () => {
  it("GivenGroupsInSeveralSections_WhenPreviewed_ThenActingRowsComeFirstEachWithItsSection", async () => {
    const step = ticket("todo");
    const batch = fakeBatch({
      merge: [row("AI-7")],
      questions: [row("q1")],
      to_done: [row("t-d", false)],
      could_not_start: [row("t-s")],
    });
    const p = await previewInbox(batch, fakeTracker([step]), OWNER, null);
    expect(p.inbox).toBe(true);
    expect(p.section).toBeUndefined();
    expect(p.label).toBe(TAKE_RECOMMENDED_INBOX_LABEL);
    expect(p.rows.map((r) => [r.subject.id, r.act, r.section])).toEqual([
      ["AI-7", true, "merge"],
      ["q1", true, "decide"],
      ["t-s", true, "failed"],
      ["t-d", false, "act"],
      [step.id, false, "act"],
    ]);
  });

  it("GivenMoreRowsThanOneRunTakes_WhenPreviewed_ThenItShowsTheCapAndSaysHowManyAreLeft", async () => {
    const many = Array.from({ length: DO_ALL_MAX + 4 }, (_, i) => row(`t-${i}`));
    const p = await previewInbox(
      fakeBatch({ merge: many.slice(0, 10), to_done: many.slice(10) }, { to_done: 3 }),
      fakeTracker([]),
      OWNER,
      null,
    );
    expect(p.rows).toHaveLength(DO_ALL_MAX);
    expect(p.more).toBe(7);
  });

  it("GivenABlockerThatStopsAllWork_WhenPreviewed_ThenItIsNotListed", async () => {
    const halting = ticket("main_red_fix");
    expect(needsYouGroupOf(halting, 0)).toBe("critical");
    const step = ticket("todo");
    const p = await previewInbox(fakeBatch({}), fakeTracker([halting, step]), OWNER, null);
    expect(p.rows.map((r) => r.subject.id)).toEqual([step.id]);
    expect(INBOX_SECTIONS).toEqual(DoAllSection.options);
  });
});

describe("runSection over the whole inbox", () => {
  it("GivenIdsFromSeveralSections_WhenRunFromTheWeb_ThenMergesRunFirstThenTheRest", async () => {
    const batch = fakeBatch({ merge: [], questions: [], to_done: [] });
    const r = await runSection(batch, OWNER, {
      projectId: null,
      ids: ["t1", "AI-1", "q1"],
      via: "web",
      pins: { "AI-1": "sha1", q1: "qp" },
      clusters: { t1: "to_done", "AI-1": "merge", q1: "questions" },
    });
    expect(r.inbox).toBe(true);
    expect(r.results.map((x) => x.subject.id)).toEqual(["AI-1", "q1", "t1"]);
    expect(vi.mocked(batch.run).mock.calls.map((c) => c[1])).toEqual([
      "merge",
      "questions",
      "to_done",
    ]);
  });

  it("GivenTheInboxOverMcp_WhenRun_ThenMergesAreSkippedAndTheRestRun", async () => {
    const batch = fakeBatch({ merge: [], to_done: [] });
    const r = await runSection(batch, OWNER, {
      projectId: null,
      ids: ["AI-1", "t1"],
      clusters: { "AI-1": "merge", t1: "to_done" },
    });
    expect(r.results.map((x) => [x.subject.id, x.outcome, x.text])).toEqual([
      ["AI-1", "skipped", MERGE_ALL_WEB_ONLY],
      ["t1", "done", "Done."],
    ]);
    expect(vi.mocked(batch.run).mock.calls.map((c) => c[1])).toEqual(["to_done"]);
  });
});
