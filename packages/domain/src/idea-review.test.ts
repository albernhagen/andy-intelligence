import {
  IDEA_REVIEW_LIMITS,
  InMemoryIdeaReviewStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  IdeaReviewService,
  REVIEW_IDEAS_TOOL,
  ideasFingerprint,
  ideasToReview,
  parseIdeaReview,
  reviewIdeasMessage,
} from "./idea-review";
import type { SortTurn } from "./new-work-sort";

const OWNER = "user:andy";

describe("IdeaReviewService", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemoryIdeaReviewStore;
  let projectId: string;
  let now: Date;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    store = new InMemoryIdeaReviewStore();
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [] })).id;
    now = new Date("2026-12-27T10:00:00.000Z");
  });

  const service = (turn: SortTurn | null) =>
    new IdeaReviewService({ tracker, milestones: null, store, turn, now: () => now });
  const idea = (title: string) => tracker.createTicket(projectId, { title }, OWNER);
  const answer =
    (recs: { key: string; move: string; reason: string }[]): SortTurn =>
    async () => ({
      kind: "done",
      runId: "run-1",
      toolInput: { summary: "Two duplicates.", recommendations: recs },
    });

  it("GivenIdeas_WhenReviewed_ThenEachGetsItsRecommendationAndItIsStored", async () => {
    const a = await idea("Add dark mode");
    const b = await idea("Old export idea");
    const turn = vi.fn(
      answer([
        { key: a.key, move: "up_next", reason: "Serves M2." },
        { key: b.key, move: "drop", reason: "Shipped in AI-9." },
      ]),
    );

    const review = await service(turn).review(projectId, OWNER);

    expect(review).toMatchObject({
      status: "done",
      by: "owner",
      summary: "Two duplicates.",
      ideaCount: 2,
      leftOut: 0,
      runId: "run-1",
    });
    expect(review.recommendations).toEqual([
      { ticketId: a.id, key: a.key, move: "up_next", reason: "Serves M2." },
      { ticketId: b.id, key: b.key, move: "drop", reason: "Shipped in AI-9." },
    ]);
    expect(await store.get(projectId)).toEqual(review);
    expect(turn).toHaveBeenCalledWith(
      expect.objectContaining({
        outputTool: REVIEW_IDEAS_TOOL,
        maxMicroUsd: IDEA_REVIEW_LIMITS.maxMicroUsd,
        maxOutputTokens: IDEA_REVIEW_LIMITS.maxOutputTokens,
      }),
    );
  });

  it("GivenChatIsOff_WhenReviewed_ThenAFailedReviewSaysWhy", async () => {
    await idea("Add dark mode");

    const review = await service(async () => ({ kind: "off", reason: "no API key" })).review(
      projectId,
      OWNER,
    );

    expect(review).toMatchObject({ status: "failed", recommendations: [] });
    expect(review.failure).toContain("no API key");
    expect((await store.get(projectId))?.status).toBe("failed");
  });

  it("GivenAGoodReview_WhenTheNextTurnFails_ThenTheGoodOneStaysStored", async () => {
    const a = await idea("Add dark mode");
    await service(answer([{ key: a.key, move: "keep", reason: "Later." }])).review(
      projectId,
      OWNER,
    );

    const failed = await service(async () => ({
      kind: "failed",
      runId: "run-2",
      reason: "overloaded",
    })).review(projectId, OWNER);

    expect(failed.status).toBe("failed");
    expect((await store.get(projectId))?.status).toBe("done");
  });

  it("GivenNoChatGateway_WhenReviewed_ThenItFailsSayingSo", async () => {
    await idea("Add dark mode");
    expect((await service(null).review(projectId, OWNER)).failure).toContain("isn't set up");
  });

  it("GivenNoIdeas_WhenReviewed_ThenNoTurnRuns", async () => {
    const turn = vi.fn(answer([]));
    const review = await service(turn).review(projectId, OWNER);
    expect(review).toMatchObject({ status: "done", ideaCount: 0, recommendations: [] });
    expect(turn).not.toHaveBeenCalled();
  });

  it("GivenAnAgent_WhenItAsksForAReview_ThenItIsRefused", async () => {
    await expect(service(answer([])).review(projectId, "agent:run-1")).rejects.toThrow(
      /only the owner/,
    );
  });

  it("GivenAnUnknownProject_WhenReviewed_ThenNotFound", async () => {
    await expect(service(answer([])).review("nope", OWNER)).rejects.toThrow(/not found/);
  });

  describe("autoPass", () => {
    it("GivenAutopilotAndNoReview_WhenThePassRuns_ThenItReviewsAsAutopilot", async () => {
      const a = await idea("Add dark mode");
      const s = service(answer([{ key: a.key, move: "keep", reason: "Later." }]));

      expect(await s.autoPass()).toEqual([projectId]);
      expect((await store.get(projectId))?.by).toBe("autopilot");
    });

    it("GivenAutopilotOff_WhenThePassRuns_ThenNothingRuns", async () => {
      await idea("Add dark mode");
      await tracker.updateProject(projectId, { autopilot: false });
      const turn = vi.fn(answer([]));

      expect(await service(turn).autoPass()).toEqual([]);
      expect(turn).not.toHaveBeenCalled();
    });

    it("GivenAReviewUnderADayOld_WhenThePassRuns_ThenItWaits", async () => {
      const a = await idea("Add dark mode");
      const s = service(answer([{ key: a.key, move: "keep", reason: "Later." }]));
      await s.review(projectId, OWNER);
      await idea("Another idea");
      now = new Date(now.getTime() + 23 * 3_600_000);

      expect(await s.autoPass()).toEqual([]);
    });

    it("GivenADayOldReviewAndTheSameIdeas_WhenThePassRuns_ThenNothingRuns", async () => {
      const a = await idea("Add dark mode");
      const turn = vi.fn(answer([{ key: a.key, move: "keep", reason: "Later." }]));
      const s = service(turn);
      await s.review(projectId, OWNER);
      now = new Date(now.getTime() + 25 * 3_600_000);

      expect(await s.autoPass()).toEqual([]);
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it("GivenADayOldReviewAndANewIdea_WhenThePassRuns_ThenItReviewsAgain", async () => {
      const a = await idea("Add dark mode");
      const s = service(answer([{ key: a.key, move: "keep", reason: "Later." }]));
      await s.review(projectId, OWNER);
      await idea("Another idea");
      now = new Date(now.getTime() + 25 * 3_600_000);

      expect(await s.autoPass()).toEqual([projectId]);
    });

    it("GivenMoreDueProjectsThanThePassTakes_WhenItRuns_ThenTheRestWait", async () => {
      for (const key of ["B", "C"]) {
        const p = await tracker.createProject({ name: key, key, repos: [] });
        await tracker.createTicket(p.id, { title: "Idea" }, OWNER);
      }
      await idea("Add dark mode");
      const s = service(answer([]));

      expect(await s.autoPass()).toHaveLength(IDEA_REVIEW_LIMITS.autoPerPass);
    });

    it("GivenADayOldGoodReviewAndAFailedTurn_WhenThePassRunsAnHourLater_ThenNoSecondTurn", async () => {
      const a = await idea("Add dark mode");
      let fail = false;
      const turn = vi.fn<SortTurn>(async () =>
        fail
          ? { kind: "failed", runId: "r", reason: "overloaded" }
          : {
              kind: "done",
              runId: "r",
              toolInput: {
                summary: "s",
                recommendations: [{ key: a.key, move: "keep", reason: "" }],
              },
            },
      );
      const s = service(turn);
      await s.review(projectId, OWNER);
      await idea("Another idea");
      fail = true;
      now = new Date(now.getTime() + 25 * 3_600_000);

      expect(await s.autoPass()).toEqual([projectId]);
      now = new Date(now.getTime() + 3_600_000);
      expect(await s.autoPass()).toEqual([]);
      expect(turn).toHaveBeenCalledTimes(2);
      expect((await store.get(projectId))?.status).toBe("done");
    });

    it("GivenAQueue_WhenThePassRuns_ThenItQueuesTheReviewAndAutoReviewRunsIt", async () => {
      const a = await idea("Add dark mode");
      const queue = new InMemoryWatchdogQueue();
      const turn = vi.fn(answer([{ key: a.key, move: "keep", reason: "Later." }]));
      const s = new IdeaReviewService({
        tracker,
        milestones: null,
        store,
        turn,
        now: () => now,
        queue,
      });

      expect(await s.autoPass()).toEqual([projectId]);
      expect(turn).not.toHaveBeenCalled();
      expect([...queue.queued.values()]).toEqual([
        expect.objectContaining({ kind: "idea_review", projectId }),
      ]);
      expect((await s.autoReview(projectId))?.by).toBe("autopilot");
      // A repeated delivery finds the project reviewed and spends nothing.
      expect(await s.autoReview(projectId)).toBeNull();
      expect(turn).toHaveBeenCalledTimes(1);
    });

    it("GivenOneProjectFails_WhenThePassRuns_ThenItCarriesOn", async () => {
      await idea("Add dark mode");
      const s = service(async () => {
        throw new Error("boom");
      });
      // The thrown turn is caught inside the review and stored as failed: the pass still ends.
      expect(await s.autoPass()).toEqual([projectId]);
      expect((await store.get(projectId))?.status).toBe("failed");
    });
  });
});

describe("parseIdeaReview", () => {
  const t = (id: string, key: string) => ({ id, key }) as Ticket;

  it("GivenUnknownAndRepeatedKeys_WhenParsed_ThenOnlyEachIdeaOnceStays", () => {
    const parsed = parseIdeaReview(
      {
        summary: "s",
        recommendations: [
          { key: "ai-1", move: "drop", reason: "x" },
          { key: "AI-1", move: "keep", reason: "y" },
          { key: "AI-99", move: "keep", reason: "z" },
        ],
      },
      [t("t1", "AI-1")],
    );
    expect(parsed?.recommendations).toEqual([
      { ticketId: "t1", key: "AI-1", move: "drop", reason: "x" },
    ]);
  });

  it("GivenAnUnknownMove_WhenParsed_ThenNull", () => {
    expect(
      parseIdeaReview(
        { summary: "s", recommendations: [{ key: "AI-1", move: "ship", reason: "" }] },
        [t("t1", "AI-1")],
      ),
    ).toBeNull();
  });
});

describe("reviewIdeasMessage", () => {
  it("GivenTicketsInEachStage_WhenBuilt_ThenEachListsItsOwnAndTextIsEscaped", async () => {
    const tracker = new InMemoryWorkTracker();
    const p = (await tracker.createProject({ name: "AI", key: "AI", repos: [] })).id;
    const ideaT = await tracker.createTicket(
      p,
      { title: "Idea <b>", body: "Line one\nline two" },
      OWNER,
    );
    const done = await tracker.createTicket(p, { title: "Shipped thing" }, OWNER);
    await tracker.updateTicket(
      p,
      done.id,
      { stage: { to: "done", forced: true, reason: null } },
      OWNER,
    );
    const tickets = await tracker.listTickets(p);
    const { ideas } = ideasToReview(tickets);

    const text = reviewIdeasMessage({ project: { name: "AI" }, milestones: [], tickets }, ideas);

    expect(text).toContain(`<ideas>\n- ${ideaT.key}: Idea &lt;b>`);
    expect(text).toContain("Line one line two");
    expect(text).toContain(`<recently_done>\n- ${done.key}: Shipped thing`);
    expect(text).toContain("<up_next>\n(none)");
  });
});

describe("ideasFingerprint", () => {
  it("GivenTheSameIdsInAnyOrder_ThenTheSameValue", () => {
    expect(ideasFingerprint(["a", "b"])).toBe(ideasFingerprint(["b", "a"]));
    expect(ideasFingerprint(["a", "b"])).not.toBe(ideasFingerprint(["a", "c"]));
  });
});
