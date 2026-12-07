import {
  InMemoryCodeHost,
  InMemoryMilestoneReviewStore,
  InMemoryMilestoneStore,
  InMemoryRunStore,
  InMemorySystemReviewStore,
  InMemoryWorkTracker,
  type MilestoneReviewOutput,
  type Project,
  type RunExecutor,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncEpicStages } from "./epic-state";
import { listedMilestoneHold, MilestoneHolds, milestoneOrderOf } from "./milestone-holds";
import { MilestoneReviewService } from "./milestone-review";
import { waitingReason } from "./milestone-review-text";
import { MilestoneService } from "./milestone-service";
import { RunService } from "./runs";
import { SystemReviewService } from "./system-reviews";
import { WorkflowExecutor } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = {
  fullName: "albernhagen/trail-log",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/trail-log",
};
const OWNER = "user:uid-1" as const;
const NOW = new Date("2026-12-03T12:00:00.000Z");

const finding = (title: string, severity: "low" | "high", epicKey: string | null = null) => ({
  title,
  severity,
  evidence: "apps/web/src/log.tsx saves without a check",
  suggestedTicket: { title: `Fix: ${title}`, body: "Check the input before saving." },
  epicKey,
});
const output = (epicKey: string | null = null): MilestoneReviewOutput => ({
  summary: "The outcome holds; one gap.",
  architecture: { summary: "Fits the ADRs.", findings: [] },
  security: { summary: "One unchecked input.", findings: [finding("Unchecked input", "high")] },
  product: {
    summary: "Runs log end to end.",
    findings: [finding("No empty state", "low", epicKey)],
  },
});
const report = (out: unknown) => ({
  status: "succeeded" as const,
  summary: "done",
  output: out,
  tokensIn: 1,
  tokensOut: 1,
  costUsd: null,
});

describe("milestone reviews (AI-483)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let store: InMemoryMilestoneReviewStore;
  let milestoneStore: InMemoryMilestoneStore;
  let milestones: MilestoneService;
  let tickets: TicketService;
  let reviews: MilestoneReviewService;
  let service: RunService;
  let project: Project;
  let epic: Ticket;
  let story: Ticket;
  let milestoneId: string;
  let systemStore: InMemorySystemReviewStore;

  const callerOf = async (runId: string): Promise<RunExecutor> =>
    (await runs.get(runId))!.executor!;
  const land = async (runId: string, out: unknown) => {
    await service.context(runId, await callerOf(runId));
    await service.report(runId, await callerOf(runId), report(out));
    return (await runs.get(runId))!;
  };
  const finish = () => tickets.move(project.id, story.id, "done", OWNER, { force: true });
  const review = () => store.get(project.id, milestoneId);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    store = new InMemoryMilestoneReviewStore();
    milestoneStore = new InMemoryMilestoneStore();
    project = await tracker.createProject({
      name: "Trail log",
      key: "TRL",
      repos: [REPO.fullName],
    });
    await tracker.updateProject(project.id, { runsAtOnce: 4 });
    // As services.ts wires it: an epic reaching Done may finish its milestone.
    const synced = syncEpicStages(tracker, (e) =>
      reviews.epicDone(e, (p, m) => service.requestMilestoneReview(p, m, "system", { auto: true })),
    );
    tickets = new TicketService(synced, null, null, () => NOW);
    milestones = new MilestoneService(synced, milestoneStore, null, () => NOW);
    epic = await tickets.create(
      project.id,
      { type: "epic", title: "Log runs", body: "", outcome: "Andy logs a run." },
      OWNER,
    );
    const m = await milestones.create(
      project.id,
      { name: "M1: Log runs", outcome: "Andy logs a run.", status: "approved" },
      OWNER,
    );
    milestoneId = m.id;
    await milestones.setEpicMilestone(project.id, epic.id, m.id, OWNER);
    story = await tickets.create(project.id, { title: "Log form", parentId: epic.id }, OWNER);
    epic = (await tracker.getTicket(project.id, epic.id))!;
    // AI-583: as services.ts wires it, the system review record mirrors each result and decision.
    systemStore = new InMemorySystemReviewStore();
    const systemReviews = new SystemReviewService(systemStore, store, milestoneStore, () => NOW);
    reviews = new MilestoneReviewService(
      synced,
      store,
      milestoneStore,
      tickets,
      runs,
      () => NOW,
      (p, m) => systemReviews.recordMilestoneReview(p, m),
    );
    service = new RunService(
      synced,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
      null,
      null,
      null,
      null,
      null,
      null,
      null, // routing
      null, // spend gate
      null, // project tasks
      null, // digest summaries
      null, // epic mode
      null, // epic tasks
      null, // verify results
      undefined, // model catalog
      reviews,
    );
  });

  describe("the automatic start", () => {
    it("GivenTheLastEpicReachesDone_WhenItsMilestoneIsApproved_ThenOneReadOnlyReviewStarts", async () => {
      await finish();

      const r = await review();
      expect(r).toMatchObject({ status: "running", starts: 1, auto: true, startedBy: "system" });
      const run = (await runs.get(r!.runId!))!;
      expect(run).toMatchObject({
        step: "milestone-review",
        ticketId: null,
        milestoneId,
        tier: "strong",
        maxTurns: 80,
      });
      expect(run.prompt).toContain("Log form");
      expect(run.prompt!.match(/<\/milestone-data>/g)).toHaveLength(1);
    });

    it("GivenAnotherEpicNotDone_WhenOneEpicReachesDone_ThenNoReview", async () => {
      const other = await tickets.create(
        project.id,
        { type: "epic", title: "Share runs", body: "", outcome: "Andy shares a run." },
        OWNER,
      );
      await milestones.setEpicMilestone(project.id, other.id, milestoneId, OWNER);
      await tickets.create(project.id, { title: "Share link", parentId: other.id }, OWNER);

      await finish();

      expect(await review()).toBeNull();
    });

    it("GivenAMilestoneNotApproved_WhenItsLastEpicReachesDone_ThenNoReview", async () => {
      await milestones.update(project.id, milestoneId, { status: "parked" }, OWNER);
      await finish();
      expect(await review()).toBeNull();
    });

    it("GivenTheDialIsFull_WhenTheLastEpicReachesDone_ThenTheReviewShowsWhyItDidNotStart", async () => {
      await tracker.updateProject(project.id, { runsAtOnce: 1 });
      await service.requestMilestoneReview(project.id, milestoneId, OWNER);
      await store.put({ ...(await review())!, status: "done" }, (await review())!.updatedAt);
      // A second milestone whose last epic finishes while the first one's task holds the dial.
      const m2 = await milestones.create(
        project.id,
        { name: "M2: Share", outcome: "Andy shares a run.", status: "approved" },
        OWNER,
      );
      const e2 = await tickets.create(
        project.id,
        { type: "epic", title: "Share", body: "", outcome: "Shared." },
        OWNER,
      );
      await milestones.setEpicMilestone(project.id, e2.id, m2.id, OWNER);
      const s2 = await tickets.create(project.id, { title: "Link", parentId: e2.id }, OWNER);

      await tickets.move(project.id, s2.id, "done", OWNER, { force: true });

      const r = await store.get(project.id, m2.id);
      expect(r).toMatchObject({ status: "failed", starts: 0 });
      expect(r!.error).toMatch(/automatic review couldn't start: .*dial/);
      expect((await reviews.waiting())[0]!.reason).toMatch(/Start it again \(3 left\)/);
    });

    it("GivenAMilestoneReviewedBefore_WhenItFinishesAgain_ThenNoSecondAutomaticReview", async () => {
      await finish();
      const first = await review();
      await tickets.move(project.id, story.id, "in_progress", OWNER, { force: true });
      await finish();
      expect((await review())!.runId).toBe(first!.runId);
    });
  });

  describe("results and decisions", () => {
    it("GivenAResult_WhenReported_ThenFindingsWaitForAndyInNeedsYou", async () => {
      await finish();
      const run = await land((await review())!.runId!, output());

      expect(run.status).toBe("succeeded");
      expect(run.summary).toMatch(/2 finding\(s\)/);
      expect(await review()).toMatchObject({ status: "waiting", outputRunId: run.id });
      const [waiting] = await reviews.waiting();
      expect(waiting).toMatchObject({ milestoneId, open: 2, severe: 1, status: "waiting" });
      expect(waiting!.reason).toBe(
        "2 finding(s) (1 high or critical) to decide: turn each into a ticket or dismiss it, then mark the review done.",
      );
    });

    it("GivenAResultMissingASection_WhenReported_ThenTheRunFailsAndTheReviewShowsIt", async () => {
      await finish();
      const { product: _p, ...partial } = output();
      void _p;
      const run = await land((await review())!.runId!, partial);

      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/product/);
      expect(await review()).toMatchObject({ status: "failed", output: null });
    });

    it("GivenAFinding_WhenTurnedIntoATicket_ThenItLandsInIdeasUnderTheNamedEpicOnce", async () => {
      await finish();
      await land((await review())!.runId!, output(epic.key));

      const { ticket, review: stored } = await reviews.decide(
        project.id,
        milestoneId,
        "product-1",
        { decision: "ticket" },
        OWNER,
      );

      expect(ticket).toMatchObject({
        title: "Fix: No empty state",
        parentId: epic.id,
        stage: "backlog",
      });
      expect(ticket!.body).toContain("apps/web/src/log.tsx saves without a check");
      expect(stored.decisions["product-1"]).toMatchObject({
        state: "ticketed",
        ticketKey: ticket!.key,
      });
      await expect(
        reviews.decide(project.id, milestoneId, "product-1", { decision: "ticket" }, OWNER),
      ).rejects.toThrow(/already/);
    });

    it("GivenTwoDecisionsAtOnce_WhenBothAreTickets_ThenOneTicketPerFindingAndBothRecorded", async () => {
      await finish();
      await land((await review())!.runId!, output(epic.key));
      const before = (await tracker.listTickets(project.id)).length;

      const [a, b] = await Promise.all([
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
        reviews.decide(project.id, milestoneId, "product-1", { decision: "ticket" }, OWNER),
      ]);

      expect((await tracker.listTickets(project.id)).length).toBe(before + 2);
      const stored = (await review())!;
      expect(stored.decisions["security-1"]).toMatchObject({ ticketKey: a.ticket!.key });
      expect(stored.decisions["product-1"]).toMatchObject({ ticketKey: b.ticket!.key });
    });

    it("GivenTheSameFindingDecidedTwiceAtOnce_ThenOnlyOneTicketIsMade", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const before = (await tracker.listTickets(project.id)).length;

      const results = await Promise.allSettled([
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await tracker.listTickets(project.id)).length).toBe(before + 1);
    });

    it("GivenTheTicketCreateFails_WhenDeciding_ThenTheFindingIsOpenAgain", async () => {
      await finish();
      await land((await review())!.runId!, output());
      vi.spyOn(tickets, "create").mockRejectedValueOnce(new Error("tracker down"));

      await expect(
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
      ).rejects.toThrow(/tracker down/);

      expect((await review())!.decisions["security-1"]).toBeUndefined();
      const { ticket } = await reviews.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );
      expect(ticket).not.toBeNull();
    });

    it("GivenTheFinalWriteFails_WhenDecidedAgainLater_ThenTheTicketIsReusedNotDuplicated", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const put = store.put.bind(store);
      vi.spyOn(store, "put")
        .mockImplementationOnce(put)
        .mockRejectedValueOnce(new Error("store down"));
      await expect(
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
      ).rejects.toThrow(/store down/);
      const count = (await tracker.listTickets(project.id)).length;
      expect((await review())!.decisions["security-1"]).toMatchObject({ ticketId: null });
      await expect(
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
      ).rejects.toThrow(/being turned into a ticket/);

      const later = new MilestoneReviewService(
        tracker,
        store,
        milestoneStore,
        tickets,
        runs,
        () => new Date(NOW.getTime() + 10 * 60_000),
      );
      const { ticket } = await later.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );

      expect((await tracker.listTickets(project.id)).length).toBe(count);
      expect((await review())!.decisions["security-1"]).toMatchObject({ ticketKey: ticket!.key });
    });

    it("GivenAFinding_WhenDismissed_ThenTheReasonIsKeptAndNoTicketMade", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const before = (await tracker.listTickets(project.id)).length;

      const { ticket, review: stored } = await reviews.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "dismiss", reason: "Checked server-side." },
        OWNER,
      );

      expect(ticket).toBeNull();
      expect(stored.decisions["security-1"]).toMatchObject({ reason: "Checked server-side." });
      expect((await tracker.listTickets(project.id)).length).toBe(before);
    });

    it("GivenAWaitingReview_WhenMarkedDone_ThenItLeavesNeedsYou", async () => {
      await finish();
      await land((await review())!.runId!, output());
      await reviews.markDone(project.id, milestoneId, OWNER);
      expect(await review()).toMatchObject({ status: "done", doneBy: OWNER });
      expect(await reviews.waiting()).toEqual([]);
    });

    it("GivenAnAgentOrSystemActor_WhenDecidingOrMarkingDone_ThenRefused", async () => {
      await finish();
      await land((await review())!.runId!, output());
      await expect(reviews.markDone(project.id, milestoneId, "system")).rejects.toThrow();
      await expect(
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, "agent:x"),
      ).rejects.toThrow();
    });
  });

  describe("manual starts and the cap", () => {
    it("GivenThreeStarts_WhenAFourthIsAsked_ThenRefusedWithTheReason", async () => {
      for (let i = 0; i < 3; i++) {
        const run = await service.requestMilestoneReview(project.id, milestoneId, OWNER);
        await land(run.id, output());
      }
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /no review starts left: each milestone gets at most 3/,
      );
      expect((await reviews.view(project.id, milestoneId)).startRefused).toMatch(
        /no review starts/,
      );
    });

    it("GivenAStartThatFailsBeforeDispatch_ThenItDoesNotUseUpAStart", async () => {
      const run = await service.requestMilestoneReview(project.id, milestoneId, OWNER);
      expect(await review()).toMatchObject({ starts: 1 });

      await reviews.startFailed(project.id, milestoneId, OWNER, false, "spend cap", run.id);

      expect(await review()).toMatchObject({ status: "failed", starts: 0 });
    });

    it("GivenTheDispatchFails_ThenTheStartStaysCounted", async () => {
      vi.spyOn(WorkflowExecutor.prototype, "start").mockRejectedValueOnce(new Error("GitHub down"));
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /GitHub down/,
      );
      expect(await review()).toMatchObject({ status: "failed", starts: 1 });
    });

    it("GivenTheSpendCapRefuses_ThenTheStartIsGivenBack", async () => {
      vi.spyOn(
        service as unknown as { reserveSpend: () => Promise<number | null> },
        "reserveSpend",
      ).mockRejectedValueOnce(new Error("spend cap reached"));
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /spend cap/,
      );
      expect(await review()).toMatchObject({ status: "failed", starts: 0 });
    });

    it("GivenASlowCallWhoseClaimWasRetaken_WhenItsTicketLands_ThenTheNewerDecisionStands", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const later = new MilestoneReviewService(
        tracker,
        store,
        milestoneStore,
        tickets,
        runs,
        () => new Date(NOW.getTime() + 10 * 60_000),
      );
      let retaken: Promise<unknown> | null = null;
      const create = tickets.create.bind(tickets);
      vi.spyOn(tickets, "create").mockImplementationOnce(async (...args) => {
        // While this call's create is in flight, its claim goes stale and another call decides.
        retaken = later.decide(
          project.id,
          milestoneId,
          "security-1",
          { decision: "dismiss", reason: "Fine." },
          OWNER,
        );
        await retaken;
        return create(...args);
      });

      const { ticket } = await reviews.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );

      expect(retaken).not.toBeNull();
      expect((await review())!.decisions["security-1"]).toMatchObject({
        state: "dismissed",
        reason: "Fine.",
      });
      // Its ticket would be an orphan: cancelled.
      expect((await tracker.getTicket(project.id, ticket!.id))!.stage).toBe("cancelled");
    });

    it("GivenOnlyACancelledTicketCarriesTheMarker_WhenAStaleClaimIsRetried_ThenAFreshTicketIsMade", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const put = store.put.bind(store);
      vi.spyOn(store, "put")
        .mockImplementationOnce(put)
        .mockRejectedValueOnce(new Error("store down"));
      await expect(
        reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER),
      ).rejects.toThrow(/store down/);
      const orphan = (await tracker.listTickets(project.id)).find((t) =>
        t.body.includes("finding security-1)"),
      )!;
      await tickets.cancel(project.id, orphan.id, OWNER);
      const later = new MilestoneReviewService(
        tracker,
        store,
        milestoneStore,
        tickets,
        runs,
        () => new Date(NOW.getTime() + 10 * 60_000),
      );

      const { ticket } = await later.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );

      expect(ticket!.id).not.toBe(orphan.id);
      expect(ticket!.stage).not.toBe("cancelled");
    });

    it("GivenASlowCallRetakenByAnotherTicketDecision_ThenOnlyOneTicketStaysOpen", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const later = new MilestoneReviewService(
        tracker,
        store,
        milestoneStore,
        tickets,
        runs,
        () => new Date(NOW.getTime() + 10 * 60_000),
      );
      const create = tickets.create.bind(tickets);
      let newer: Ticket | null = null;
      vi.spyOn(tickets, "create").mockImplementationOnce(async (...args) => {
        // While this call's create is in flight, its claim goes stale and another call tickets it.
        newer = (
          await later.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER)
        ).ticket;
        return create(...args);
      });

      await reviews.decide(project.id, milestoneId, "security-1", { decision: "ticket" }, OWNER);

      const open = (await tracker.listTickets(project.id)).filter(
        (t) => t.body.includes("finding security-1)") && t.stage !== "cancelled",
      );
      expect(open.map((t) => t.id)).toEqual([newer!.id]);
      expect((await review())!.decisions["security-1"]).toMatchObject({ ticketId: newer!.id });
    });

    it("GivenAStaleClaimsCallLandsAfterTheRetry_ThenTheRetrySweepsItsDuplicate", async () => {
      await finish();
      await land((await review())!.runId!, output());
      const later = new MilestoneReviewService(
        tracker,
        store,
        milestoneStore,
        tickets,
        runs,
        () => new Date(NOW.getTime() + 10 * 60_000),
      );
      // The first call claims, then dies before its ticket lands (its create hangs).
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const create = tickets.create.bind(tickets);
      vi.spyOn(tickets, "create")
        .mockImplementationOnce(async (...args) => {
          await gate;
          return create(...args);
        })
        .mockImplementationOnce(async (...args) => {
          // The retry's lookup found nothing; now the first call's ticket lands, then ours.
          release();
          await new Promise((r) => setTimeout(r, 0));
          return create(...args);
        });
      const first = reviews.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );
      await new Promise((r) => setTimeout(r, 0));

      const { ticket } = await later.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "ticket" },
        OWNER,
      );
      await first;

      const open = (await tracker.listTickets(project.id)).filter(
        (t) => t.body.includes("finding security-1)") && t.stage !== "cancelled",
      );
      expect(open.map((t) => t.id)).toEqual([ticket!.id]);
    });

    it("GivenAPausedProject_WhenAReviewIsAsked_ThenRefused", async () => {
      await tracker.updateProject(project.id, { paused: true });
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /paused/,
      );
    });

    it("GivenAReviewRunning_WhenAnotherIsAsked_ThenRefused", async () => {
      await service.requestMilestoneReview(project.id, milestoneId, OWNER);
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /is running/,
      );
    });

    it("GivenAMilestoneNotApproved_WhenStartedByHand_ThenRefused", async () => {
      await milestones.update(project.id, milestoneId, { status: "not_reviewed" }, OWNER);
      await expect(service.requestMilestoneReview(project.id, milestoneId, OWNER)).rejects.toThrow(
        /isn't approved/,
      );
    });

    it("GivenAnAutomaticStartAsked_WhenTheCallerIsNotTheOwner_ThenOnlyTheAutoFlagSkipsTheCheck", async () => {
      await expect(
        service.requestMilestoneReview(project.id, milestoneId, "system"),
      ).rejects.toThrow();
    });
  });

  describe("milestones in order", () => {
    it("GivenAFinishedMilestoneWhoseReviewIsOpen_WhenALaterTicketDispatches_ThenItWaitsNamingTheReview", async () => {
      await tracker.updateProject(project.id, { milestonesInOrder: true });
      await finish();
      const m2 = await milestones.create(
        project.id,
        { name: "M2: Share", outcome: "Andy shares a run.", status: "approved" },
        OWNER,
      );
      const e2 = await tickets.create(
        project.id,
        { type: "epic", title: "Share", body: "", outcome: "Shared." },
        OWNER,
      );
      await milestones.setEpicMilestone(project.id, e2.id, m2.id, OWNER);
      const s2 = await tickets.create(project.id, { title: "Link", parentId: e2.id }, OWNER);
      const all = await tracker.listTickets(project.id);
      const p = (await tracker.getProject(project.id))!;
      const reader = {
        get: (pid: string, id: string) => milestoneStore.get(pid, id),
        list: (pid: string) => milestoneStore.list(pid),
        listOpenReviews: async (pid: string) =>
          (await store.listOpen(pid)).map((r) => r.milestoneId),
      };
      const hold = () =>
        new MilestoneHolds(reader, project.id, milestoneOrderOf(p, tracker)).reasonFor(s2, all);

      expect(await hold()).toBe(
        "The review of milestone M1: Log runs isn't marked done (milestones in order)",
      );
      expect(
        listedMilestoneHold(
          { ...s2, stage: "ready" },
          all,
          await milestoneStore.list(project.id),
          true,
          [milestoneId],
        ),
      ).toBe("The review of milestone M1: Log runs isn't marked done (milestones in order)");

      await land((await review())!.runId!, output());
      await reviews.markDone(project.id, milestoneId, OWNER);
      expect(await hold()).toBeNull();
      expect((await reviews.view(project.id, milestoneId)).holdsNext).toBe(false);
    });
  });

  it("GivenAFailedReview_WhenItsLineIsWritten_ThenItSaysWhatToDo", () => {
    expect(
      waitingReason({ status: "failed", error: "The review failed.", starts: 3 }, 0, 0, true),
    ).toBe("The review failed. Mark it done. The next milestone waits until then.");
  });

  describe("system review record (AI-583)", () => {
    it("GivenNoResultYet_WhenTheReviewRuns_ThenNothingIsRecorded", async () => {
      await finish();
      expect(await systemStore.list(project.id, 10)).toEqual([]);
    });

    it("GivenAResultLands_WhenRecorded_ThenOneRunPerSectionWithItsFindingsAndVerdict", async () => {
      await finish();
      const runId = (await review())!.runId!;
      await land(runId, output());

      const recorded = await systemStore.list(project.id, 10);
      expect(recorded.map((r) => r.type).sort()).toEqual(["architecture", "product", "security"]);
      const byType = Object.fromEntries(recorded.map((r) => [r.type, r]));
      expect(byType.architecture).toMatchObject({
        verdict: "pass",
        findings: [],
        findingsTotal: 0,
      });
      expect(byType.security).toMatchObject({
        verdict: "concerns",
        summary: "One unchecked input.",
        ranAt: NOW.toISOString(),
        severityCounts: { critical: 0, high: 1, medium: 0, low: 0 },
        source: {
          kind: "milestone_review",
          milestoneId,
          milestoneName: "M1: Log runs",
          reviewRunId: runId,
        },
        findings: [{ id: "security-1", title: "Unchecked input", status: "open", ticketKey: null }],
      });
      expect(byType.product!.verdict).toBe("pass");
    });

    it("GivenFindings_WhenAndyTicketsOrDismissesThem_ThenEachDecisionIsStoredOnItsFinding", async () => {
      await finish();
      await land((await review())!.runId!, output(epic.key));

      const { ticket } = await reviews.decide(
        project.id,
        milestoneId,
        "product-1",
        { decision: "ticket" },
        OWNER,
      );
      await reviews.decide(
        project.id,
        milestoneId,
        "security-1",
        { decision: "dismiss", reason: "Input is checked server-side." },
        OWNER,
      );

      const recorded = await systemStore.list(project.id, 10);
      const find = (type: string) => recorded.find((r) => r.type === type)!.findings[0];
      expect(find("product")).toMatchObject({ status: "ticketed", ticketKey: ticket!.key });
      expect(find("security")).toMatchObject({
        status: "dismissed",
        reason: "Input is checked server-side.",
        ticketKey: null,
      });
    });
  });
});
