import { describe, expect, it } from "vitest";
import {
  Assumption,
  CodeHostEvent,
  Project,
  Question,
  QuotaClear,
  QuotaReading,
  Repo,
  RepoToken,
  Run,
  Stage,
  Ticket,
  TicketEvent,
} from "../entities";
import {
  DependencyAlertListing,
  ImageScanListing,
  RunHandle,
  RunReport,
  WorkTrackerError,
  type CodeEventLog,
  type CodeHost,
  EvalCaseResult,
  type Evaluator,
  type Executor,
  type QuotaStore,
  quotaClearId,
  type NewRun,
  type RunRequest,
  type RunStore,
  type WatchdogQueue,
  type WorkTracker,
} from "../ports";

/**
 * Contract suites: every adapter for a port must pass its suite.
 * Real adapters call these from their own test files with a factory that
 * points at a sandbox (e.g., a scratch GitHub repo). Fakes run them in CI.
 */

const uniqueKey = () => `T${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;

async function rejectsWith(promise: Promise<unknown>, code: WorkTrackerError["code"]) {
  await expect(promise).rejects.toMatchObject({ name: "WorkTrackerError", code });
}

/**
 * Every test makes its own project with a random key, so the suite can run against a shared
 * store (e.g. the Firestore emulator) without cleanup.
 */
export function workTrackerContract(name: string, make: () => Promise<WorkTracker>): void {
  describe(`WorkTracker contract: ${name}`, () => {
    async function setup() {
      const tracker = await make();
      const project = await tracker.createProject({ name: "Demo", key: uniqueKey() });
      const ticket = await tracker.createTicket(
        project.id,
        { type: "feature", title: "First" },
        "andy",
      );
      return { tracker, project, ticket };
    }

    it("GivenANewProject_WhenCreated_ThenItIsReadableAndListed", async () => {
      const tracker = await make();
      const key = uniqueKey();
      const project = await tracker.createProject({ name: "P", key });
      expect(Project.parse(project)).toEqual(project);
      expect(project.id).toBe(key.toLowerCase());
      expect(await tracker.getProject(project.id)).toEqual(project);
      expect((await tracker.listProjects()).map((p) => p.id)).toContain(project.id);
      expect(await tracker.getProject("does-not-exist")).toBeNull();
    });

    it("GivenAdrReservations_WhenReserved_ThenEachIsAboveTheIndexAndEveryEarlierOne", async () => {
      const { tracker, project } = await setup();
      const other = await tracker.createProject({ name: "Other", key: uniqueKey() });
      expect(await tracker.reserveAdrNumber(project.id, 82)).toBe(83);
      expect(await tracker.reserveAdrNumber(project.id, 82)).toBe(84);
      expect(await tracker.reserveAdrNumber(project.id, 90)).toBe(91);
      expect(await tracker.reserveAdrNumber(other.id, 1)).toBe(2);
      // No concurrent burst here: like the ticket-key counter, uniqueness is the transaction's,
      // and contended transactions stall the emulator for seconds (ADR-0080).
      expect(await tracker.reserveAdrNumber(project.id, 82)).toBe(92);
      await rejectsWith(tracker.reserveAdrNumber("does-not-exist", 1), "not_found");
    });

    const hold = (holder: string, now = "2026-11-27T10:00:00.000Z") => ({
      holder,
      now,
      expiresAt: "2026-12-04T10:00:00.000Z",
      perHolder: 2,
      perProject: 3,
    });

    it("GivenSessionHoldsAndRuns_WhenBothReserve_ThenTheyShareOneSequence", async () => {
      const { tracker, project } = await setup();
      expect(await tracker.holdAdrNumber(project.id, 160, hold("AI-1"))).toMatchObject({
        ok: true,
        hold: { number: 161, holder: "AI-1" },
      });
      expect(await tracker.reserveAdrNumber(project.id, 160)).toBe(162);
      expect(await tracker.holdAdrNumber(project.id, 160, hold("AI-2"))).toMatchObject({
        hold: { number: 163 },
      });
      await rejectsWith(tracker.holdAdrNumber("does-not-exist", 1, hold("AI-1")), "not_found");
    });

    it("GivenHoldsAtTheCaps_WhenAnotherIsAsked_ThenItIsRefusedAndNothingIsReserved", async () => {
      const { tracker, project } = await setup();
      await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      const full = await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      expect(full).toMatchObject({ ok: false, reason: "holder_cap" });
      expect(full.ok ? [] : full.open.map((h) => h.number)).toEqual([11, 12]);
      await tracker.holdAdrNumber(project.id, 10, hold("AI-2"));
      expect(await tracker.holdAdrNumber(project.id, 10, hold("AI-3"))).toMatchObject({
        ok: false,
        reason: "project_cap",
      });
      expect(await tracker.reserveAdrNumber(project.id, 10)).toBe(14);
    });

    it("GivenReleasedOrExpiredHolds_WhenAskedAgain_ThenTheSlotIsFreeAndNoNumberIsReissued", async () => {
      const { tracker, project } = await setup();
      await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      expect(await tracker.releaseAdrHolds(project.id, "AI-1")).toEqual([11, 12]);
      expect(await tracker.releaseAdrHolds(project.id, "AI-1")).toEqual([]);
      expect(await tracker.holdAdrNumber(project.id, 10, hold("AI-1"))).toMatchObject({
        hold: { number: 13 },
      });
      await tracker.holdAdrNumber(project.id, 10, hold("AI-1"));
      const later = "2026-12-05T00:00:00.000Z";
      expect(await tracker.holdAdrNumber(project.id, 10, hold("AI-1", later))).toMatchObject({
        ok: true,
        hold: { number: 15 },
      });
    });

    it("GivenAProject_WhenAutoRefineIsTurnedOff_ThenItIsStoredAndDefaultsOnForNewProjects", async () => {
      const tracker = await make();
      const created = await tracker.createProject({ name: "Settings", key: uniqueKey() });
      expect(created.autoRefine).toBe(true);
      const updated = await tracker.updateProject(created.id, { autoRefine: false });
      expect(updated).toEqual({ ...created, autoRefine: false });
      expect(await tracker.getProject(created.id)).toEqual(updated);
      await expect(tracker.updateProject("nope", { autoRefine: true })).rejects.toMatchObject({
        code: "not_found",
      });
    });

    it("GivenACheckOnTheStoredProject_WhenItAnswersFalse_ThenConflictAndNothingIsWritten", async () => {
      const tracker = await make();
      const created = await tracker.createProject({ name: "Guarded", key: uniqueKey() });
      const updated = await tracker.updateProject(
        created.id,
        { autoRefine: false },
        (current) => current.autoRefine,
      );
      expect(updated.autoRefine).toBe(false);
      await expect(
        tracker.updateProject(created.id, { autoBuild: true }, (current) => current.autoRefine),
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await tracker.getProject(created.id))?.autoBuild).toBe(false);
    });

    it("GivenAutoRefineOff_WhenAutoBuildIsTurnedOn_ThenAutoRefineStaysOffAndAutoBuildDefaultsOff", async () => {
      const tracker = await make();
      const created = await tracker.createProject({ name: "Build", key: uniqueKey() });
      expect(created.autoBuild).toBe(false);
      await tracker.updateProject(created.id, { autoRefine: false });
      const updated = await tracker.updateProject(created.id, { autoBuild: true });
      expect(updated).toEqual({ ...created, autoRefine: false, autoBuild: true });
      expect(await tracker.getProject(created.id)).toEqual(updated);
    });

    it("GivenAnExistingKey_WhenCreatingAProject_ThenConflict", async () => {
      const { tracker, project } = await setup();
      await rejectsWith(tracker.createProject({ name: "Again", key: project.key }), "conflict");
    });

    it("GivenAProject_WhenCreatingTickets_ThenKeysIncrementInBacklogWithACreatedEvent", async () => {
      const { tracker, project, ticket } = await setup();
      const second = await tracker.createTicket(
        project.id,
        { type: "bug", title: "Second" },
        "andy",
      );
      expect(Ticket.parse(ticket)).toEqual(ticket);
      expect([ticket.key, second.key]).toEqual([`${project.key}-1`, `${project.key}-2`]);
      expect(ticket.stage).toBe("backlog");
      expect(await tracker.getTicket(project.id, ticket.id)).toEqual(ticket);
      const events = await tracker.listEvents(project.id, ticket.id);
      expect(events.map((e) => e.kind)).toEqual(["created"]);
      for (const e of events) expect(TicketEvent.parse(e)).toEqual(e);
    });

    it("GivenOnlyATitle_WhenATicketIsCreated_ThenTypeIsEmptyAndScopeListsAreEmpty", async () => {
      const { tracker, project } = await setup();
      const ticket = await tracker.createTicket(project.id, { title: "Just a title" }, "andy");
      expect(ticket).toMatchObject({ type: null, outOfScope: [], touches: [] });
      expect(await tracker.getTicket(project.id, ticket.id)).toEqual(ticket);
    });

    it("GivenATicket_WhenTypeAndScopeListsAreSet_ThenTheyAreStoredAndRecorded", async () => {
      const { tracker, project } = await setup();
      const ticket = await tracker.createTicket(project.id, { title: "Scope" }, "andy");
      const fields = {
        type: "chore" as const,
        outOfScope: ["the UI"],
        touches: ["packages/store/**"],
      };
      const updated = await tracker.updateTicket(project.id, ticket.id, { fields }, "andy");
      expect(updated).toMatchObject(fields);
      expect(await tracker.getTicket(project.id, ticket.id)).toEqual(updated);
      const events = await tracker.listEvents(project.id, ticket.id);
      expect(Object.keys(events[1]?.data.diff as object).sort()).toEqual([
        "outOfScope",
        "touches",
        "type",
      ]);
    });

    it("GivenAnArchivedTicketWithScope_WhenAnotherFieldIsEdited_ThenArchivedAndScopeStay", async () => {
      const { tracker, project, ticket } = await setup();
      const fields = { archived: true, outOfScope: ["the UI"], touches: ["apps/api/**"] };
      await tracker.updateTicket(project.id, ticket.id, { fields }, "andy");
      const edited = await tracker.updateTicket(
        project.id,
        ticket.id,
        { fields: { title: "Renamed" } },
        "andy",
      );
      expect(edited).toMatchObject({ ...fields, title: "Renamed" });
    });

    it("GivenTooManyOrTooLongScopeItems_WhenSet_ThenTheChangeIsRejected", async () => {
      const { tracker, project, ticket } = await setup();
      for (const touches of [Array(21).fill("a"), ["x".repeat(301)]]) {
        await expect(
          tracker.updateTicket(project.id, ticket.id, { fields: { touches } }, "andy"),
        ).rejects.toThrow();
      }
      expect((await tracker.getTicket(project.id, ticket.id))?.touches).toEqual([]);
    });

    it("GivenAnUnknownProjectOrTicket_WhenAccessed_ThenNullOrNotFound", async () => {
      const { tracker, project, ticket } = await setup();
      expect(await tracker.getTicket(project.id, "nope")).toBeNull();
      expect(await tracker.getTicket("other-project", ticket.id)).toBeNull();
      await rejectsWith(
        tracker.createTicket("nope", { type: "chore", title: "x" }, "andy"),
        "not_found",
      );
      await rejectsWith(
        tracker.updateTicket(project.id, "nope", { fields: {} }, "andy"),
        "not_found",
      );
      await rejectsWith(tracker.addComment(project.id, "nope", "x", "andy"), "not_found");
      await rejectsWith(
        tracker.askQuestion(project.id, "nope", { text: "?" }, "andy"),
        "not_found",
      );
    });

    it("GivenAnUpNextTicket_WhenItLeavesBacklog_ThenItsUpNextPlaceIsCleared", async () => {
      const { tracker, project: p, ticket: t } = await setup();
      expect(t.upNextRank).toBeNull();
      await tracker.updateTicket(p.id, t.id, { fields: { upNextRank: "0000000001" } }, "andy");
      const moved = await tracker.updateTicket(
        p.id,
        t.id,
        { stage: { to: "ready", forced: false, reason: null } },
        "system",
      );
      expect(moved).toMatchObject({ stage: "ready", upNextRank: null, upNextAt: null });
    });

    it("GivenAFlaggedTicket_WhenItReachesDone_ThenTheFlagIsCleared", async () => {
      const { tracker, project: p, ticket: t } = await setup();
      await tracker.updateTicket(p.id, t.id, { fields: { needsAttention: true } }, "andy");
      const done = await tracker.updateTicket(
        p.id,
        t.id,
        { stage: { to: "done", forced: true, reason: null } },
        "andy",
      );
      expect(done.needsAttention).toBe(false);
    });

    it("GivenTheSystemOrAnAgent_WhenItFlagsWithoutAReason_ThenRefused", async () => {
      // ADR-0189 (Andy, 2026-12-02): nothing flags Andy without a why and a next step.
      const { tracker, project: p, ticket: t } = await setup();
      for (const actor of ["system", "agent:r1", "autopilot"] as const) {
        await expect(
          tracker.updateTicket(p.id, t.id, { fields: { needsAttention: true } }, actor),
        ).rejects.toThrow(/without a reason/);
        await expect(
          tracker.createTicket(p.id, { title: "Flagged", needsAttention: true }, actor),
        ).rejects.toThrow(/without a reason/);
      }
      expect((await tracker.getTicket(p.id, t.id))?.needsAttention).toBe(false);
    });

    it("GivenAFlaggedTicket_WhenTheSystemDropsOnlyItsReason_ThenRefused", async () => {
      // AI-719: MEDI-15 sat in Needs-you with no reason after a task start dropped only the reason.
      const { tracker, project: p, ticket: t } = await setup();
      const needsYouReason = {
        kind: "system" as const,
        cause: "plan_review" as const,
        note: "A plan waits for your approval.",
        at: "2026-12-02T00:00:00.000Z",
      };
      await tracker.updateTicket(
        p.id,
        t.id,
        { fields: { needsAttention: true, needsYouReason } },
        "system",
      );
      for (const actor of ["system", "agent:r1", "autopilot"] as const) {
        await expect(
          tracker.updateTicket(p.id, t.id, { fields: { needsYouReason: null } }, actor),
        ).rejects.toThrow(/dropped its Needs-you reason/);
      }
      expect(await tracker.getTicket(p.id, t.id)).toMatchObject({ needsYouReason });
      const cleared = await tracker.updateTicket(
        p.id,
        t.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      );
      expect(cleared).toMatchObject({ needsAttention: false, needsYouReason: null });
    });

    it("GivenASystemFlagWithAReason_WhenWritten_ThenTheReasonIsStored", async () => {
      const { tracker, project: p, ticket: t } = await setup();
      const needsYouReason = {
        kind: "system" as const,
        cause: "verifying_stuck" as const,
        note: "In Verifying for over 2 hours.",
        at: "2026-12-02T00:00:00.000Z",
      };
      const flagged = await tracker.updateTicket(
        p.id,
        t.id,
        { fields: { needsAttention: true, needsYouReason } },
        "system",
      );
      expect(flagged).toMatchObject({ needsAttention: true, needsYouReason });
      const made = await tracker.createTicket(
        p.id,
        {
          title: "Todo",
          needsAttention: true,
          needsYouReason: { ...needsYouReason, cause: "todo" },
        },
        "system",
      );
      expect(made.needsYouReason).toMatchObject({ kind: "system", cause: "todo" });
    });

    it("GivenFractionalRanks_WhenListed_ThenSortedByCodeUnitOrder", async () => {
      // Board reorders (AI-28) write ranks such as "0000000001.5"; '.' sorts before digits.
      const { tracker, project, ticket } = await setup();
      const ids = [ticket.id];
      for (const title of ["Two", "Three"]) {
        ids.push((await tracker.createTicket(project.id, { title }, "andy")).id);
      }
      const ranks = ["0000000001.5", "0000000001", "0000000001.05"];
      for (const [i, id] of ids.entries()) {
        await tracker.updateTicket(project.id, id, { fields: { rank: ranks[i] } }, "andy");
      }
      expect((await tracker.listTickets(project.id)).map((t) => t.rank)).toEqual([
        "0000000001",
        "0000000001.05",
        "0000000001.5",
      ]);
    });

    it("GivenTickets_WhenListed_ThenSortedByRankAndFilterable", async () => {
      const { tracker, project, ticket } = await setup();
      const second = await tracker.createTicket(
        project.id,
        { type: "chore", title: "Two" },
        "andy",
      );
      await tracker.updateTicket(
        project.id,
        second.id,
        { stage: { to: "ready", reason: null } },
        "andy",
      );
      expect((await tracker.listTickets(project.id)).map((t) => t.id)).toEqual([
        ticket.id,
        second.id,
      ]);
      expect((await tracker.listTickets(project.id, { stage: "ready" })).map((t) => t.id)).toEqual([
        second.id,
      ]);
      await tracker.updateTicket(
        project.id,
        ticket.id,
        { fields: { needsAttention: true } },
        "andy",
      );
      expect(
        (await tracker.listTickets(project.id, { needsAttention: true })).map((t) => t.id),
      ).toEqual([ticket.id]);
    });

    it("GivenUpNextAndIdeasTickets_WhenListedByUpNext_ThenOnlyBacklogTicketsWithAnUpNextRank", async () => {
      const { tracker, project, ticket } = await setup();
      const upNext = await tracker.createTicket(project.id, { title: "Up next" }, "andy");
      await tracker.updateTicket(project.id, upNext.id, { fields: { upNextRank: "m" } }, "andy");
      const moved = await tracker.createTicket(project.id, { title: "Moved on" }, "andy");
      await tracker.updateTicket(
        project.id,
        moved.id,
        { fields: { upNextRank: "n" }, stage: { to: "ready", reason: null } },
        "andy",
      );
      const ids = (await tracker.listTickets(project.id, { upNext: true })).map((t) => t.id);
      expect(ids).toEqual([upNext.id]);
      expect(ids).not.toContain(ticket.id);
    });

    it("GivenQueuedAndClearedStarts_WhenListedByQueued_ThenOnlyTicketsStillQueued", async () => {
      const { tracker, project, ticket } = await setup();
      const queue = async (title: string) => {
        const t = await tracker.createTicket(project.id, { title }, "andy");
        return tracker.updateTicket(
          project.id,
          t.id,
          { fields: { queuedStep: "build", queuedAt: "2026-12-13T12:00:00.000Z" } },
          "system",
        );
      };
      const queued = await queue("Queued");
      const cleared = await queue("Cleared");
      await tracker.updateTicket(
        project.id,
        cleared.id,
        { fields: { queuedStep: null, queuedAt: null } },
        "system",
      );
      const found = await tracker.listTickets(project.id, { queued: true });
      expect(found.map((t) => t.id)).toEqual([queued.id]);
      expect(found[0]).toMatchObject({ queuedStep: "build", queuedAt: "2026-12-13T12:00:00.000Z" });
      expect(found.map((t) => t.id)).not.toContain(ticket.id);
    });

    it("GivenEpicsInMilestones_WhenListedByMilestone_ThenOnlyThatMilestonesTicketsReturn", async () => {
      const { tracker, project } = await setup();
      const epic = async (title: string, milestoneId: string | null) => {
        const t = await tracker.createTicket(project.id, { title, type: "epic" }, "andy");
        return tracker.updateTicket(project.id, t.id, { fields: { milestoneId } }, "andy");
      };
      const e1 = await epic("E1", "m1");
      await epic("E2", "m2");
      await epic("E3", null);

      const listed = await tracker.listTickets(project.id, { milestoneId: "m1" });

      expect(listed.map((t) => t.id)).toEqual([e1.id]);
    });

    it("GivenAnEpicWithChildren_WhenListedOrCountedByParent_ThenOnlyItsChildrenCountArchivedToo", async () => {
      const { tracker, project, ticket } = await setup();
      const epic = await tracker.createTicket(project.id, { title: "E", type: "epic" }, "andy");
      const a = await tracker.createTicket(project.id, { title: "A", parentId: epic.id }, "andy");
      const b = await tracker.createTicket(project.id, { title: "B", parentId: epic.id }, "andy");
      await tracker.updateTicket(
        project.id,
        b.id,
        { stage: { to: "done", reason: null }, fields: { rank: "0" } },
        "andy",
      );

      const children = await tracker.listTickets(project.id, { parentId: epic.id });

      expect(children.map((t) => t.id)).toEqual([b.id, a.id]);
      expect(children.map((t) => t.id)).not.toContain(ticket.id);
      expect(await tracker.listTickets(project.id, { parentId: epic.id, stage: "done" })).toEqual([
        expect.objectContaining({ id: b.id }),
      ]);
      await tracker.updateTicket(project.id, b.id, { fields: { archived: true } }, "andy");
      expect(await tracker.countChildrenByStage(project.id, epic.id)).toEqual({
        ...Object.fromEntries(Stage.options.map((s) => [s, 0])),
        backlog: 1,
        done: 1,
      });
    });

    it("GivenAnArchivedTicket_WhenListedByArchived_ThenOnlyMatchingTicketsAreReturned", async () => {
      const { tracker, project, ticket } = await setup();
      expect(ticket.archived).toBe(false);
      const second = await tracker.createTicket(
        project.id,
        { type: "chore", title: "Two" },
        "andy",
      );
      await tracker.updateTicket(project.id, second.id, { fields: { archived: true } }, "andy");
      const ids = async (archived?: boolean) =>
        (await tracker.listTickets(project.id, { archived })).map((t) => t.id);
      expect(await ids(true)).toEqual([second.id]);
      expect(await ids(false)).toEqual([ticket.id]);
      expect(await ids()).toEqual([ticket.id, second.id]);
    });

    it("GivenTicketsInTwoProjects_WhenLookedUpByKey_ThenOnlyTheProjectsOwnTicketIsFound", async () => {
      const { tracker, project, ticket } = await setup();
      const other = await tracker.createProject({ name: "Other", key: uniqueKey() });
      const elsewhere = await tracker.createTicket(other.id, { title: "Elsewhere" }, "andy");
      expect(await tracker.getTicketByKey(project.id, ticket.key)).toEqual(ticket);
      expect(await tracker.getTicketByKey(project.id, elsewhere.key)).toBeNull();
      expect(await tracker.getTicketByKey(project.id, `${project.key}-999`)).toBeNull();
      expect(await tracker.getTicketByKey("nope", ticket.key)).toBeNull();
    });

    it("GivenTicketsInSeveralStages_WhenCounted_ThenEveryStageHasItsUnarchivedCount", async () => {
      const { tracker, project, ticket } = await setup();
      const add = async (title: string) =>
        (await tracker.createTicket(project.id, { title }, "andy")).id;
      const [ready, done, archived] = await Promise.all([add("R"), add("D"), add("A")]);
      const moveTo = async (id: string, to: Stage) =>
        tracker.updateTicket(project.id, id, { stage: { to, reason: null } }, "andy");
      await moveTo(ready, "ready");
      await moveTo(done, "done");
      await moveTo(archived, "done");
      await tracker.updateTicket(project.id, archived, { fields: { archived: true } }, "andy");
      const other = await tracker.createProject({ name: "Other", key: uniqueKey() });
      await tracker.createTicket(other.id, { title: "Elsewhere" }, "andy");
      // ADR-0164: epics are left out of the counts, in any stage.
      const epic = await tracker.createTicket(project.id, { title: "E", type: "epic" }, "andy");
      await moveTo(epic.id, "ready");

      expect(await tracker.countByStage(project.id)).toEqual({
        backlog: 1,
        ready: 1,
        in_progress: 0,
        ready_for_review: 0,
        verifying: 0,
        done: 1,
        cancelled: 0,
      });
      expect(ticket.stage).toBe("backlog");
      expect(await tracker.countByStage("nope")).toEqual(
        Object.fromEntries(Stage.options.map((s) => [s, 0])),
      );
    });

    it("GivenFieldAndStageChanges_WhenUpdated_ThenHistoryRecordsOnlyRealChanges", async () => {
      const { tracker, project, ticket } = await setup();
      const updated = await tracker.updateTicket(
        project.id,
        ticket.id,
        {
          fields: { title: "Renamed", body: ticket.body },
          stage: { to: "ready", forced: true, reason: "why" },
        },
        "andy",
      );
      expect(updated).toMatchObject({ title: "Renamed", stage: "ready" });
      expect(await tracker.getTicket(project.id, ticket.id)).toEqual(updated);
      const events = await tracker.listEvents(project.id, ticket.id);
      expect(events.map((e) => e.kind)).toEqual(["created", "fields_changed", "stage_changed"]);
      expect(events[1]?.data).toEqual({ diff: { title: { from: "First", to: "Renamed" } } });
      expect(events[2]).toMatchObject({
        body: "why",
        data: { from: "backlog", to: "ready", forced: true },
      });
    });

    it("GivenANoOpChange_WhenUpdated_ThenNoEventAndUpdatedAtUnchanged", async () => {
      const { tracker, project, ticket } = await setup();
      const same = await tracker.updateTicket(
        project.id,
        ticket.id,
        { fields: { title: "First" } },
        "andy",
      );
      expect(same.updatedAt).toBe(ticket.updatedAt);
      expect(await tracker.listEvents(project.id, ticket.id)).toHaveLength(1);
    });

    it("GivenAStaleRead_WhenUpdatingWithIfUpdatedAt_ThenConflict", async () => {
      const { tracker, project, ticket } = await setup();
      await new Promise((r) => setTimeout(r, 5));
      await tracker.updateTicket(project.id, ticket.id, { fields: { title: "A" } }, "andy");
      await rejectsWith(
        tracker.updateTicket(
          project.id,
          ticket.id,
          { fields: { title: "B" }, ifUpdatedAt: ticket.updatedAt },
          "andy",
        ),
        "conflict",
      );
    });

    it("GivenATicket_WhenCommented_ThenACommentEventByThatActor", async () => {
      const { tracker, project, ticket } = await setup();
      const comment = await tracker.addComment(project.id, ticket.id, "hello", "agent:run-1");
      expect(comment).toMatchObject({
        kind: "comment",
        body: "hello",
        actor: "agent:run-1",
        runId: "run-1",
      });
      expect((await tracker.listEvents(project.id, ticket.id)).at(-1)).toEqual(comment);
    });

    it("GivenATicket_WhenAPullRequestIsLinked_ThenAPrLinkedEventAndTheTicketIsUnchanged", async () => {
      const { tracker, project, ticket } = await setup();
      const link = { number: 7, url: "https://example.com/pr/7", state: "merged" } as const;
      const linked = await tracker.linkPullRequest(project.id, ticket.id, link, "system");
      expect(linked).toMatchObject({ kind: "pr_linked", actor: "system", data: link });
      expect((await tracker.listEvents(project.id, ticket.id)).at(-1)).toEqual(linked);
      expect(await tracker.getTicket(project.id, ticket.id)).toEqual(ticket);
      await rejectsWith(tracker.linkPullRequest(project.id, "nope", link, "system"), "not_found");
    });

    it("GivenTwoLinkedPullRequests_WhenTheLatestIsRead_ThenItIsTheNewestLink", async () => {
      const { tracker, project, ticket } = await setup();
      expect(await tracker.getLatestPullRequest(project.id, ticket.id)).toBeNull();
      await tracker.addComment(project.id, ticket.id, "not a link", "andy");
      const first = { number: 7, url: "https://example.com/pr/7", state: "closed" } as const;
      const second = { number: 8, url: "https://example.com/pr/8", state: "open" } as const;
      await tracker.linkPullRequest(project.id, ticket.id, first, "system");
      await tracker.linkPullRequest(project.id, ticket.id, second, "system");
      expect(await tracker.getLatestPullRequest(project.id, ticket.id)).toEqual(second);
      expect(await tracker.getLatestPullRequest(project.id, "nope")).toBeNull();
    });

    it("GivenAHistoryWithStageMoves_WhenStageChangesAreListed_ThenOnlyTheMovesComeBackOldestFirst", async () => {
      const { tracker, project, ticket } = await setup();
      expect(await tracker.listStageChanges(project.id, ticket.id)).toEqual([]);
      await tracker.addComment(project.id, ticket.id, "not a move", "andy");
      await tracker.updateTicket(
        project.id,
        ticket.id,
        { stage: { to: "ready", forced: true, reason: "why" } },
        "andy",
      );
      await tracker.updateTicket(
        project.id,
        ticket.id,
        { stage: { to: "backlog", forced: true, reason: "back" } },
        "andy",
      );
      const all = await tracker.listEvents(project.id, ticket.id);
      expect(await tracker.listStageChanges(project.id, ticket.id)).toEqual(
        all.filter((e) => e.kind === "stage_changed"),
      );
      expect((await tracker.listStageChanges(project.id, ticket.id)).map((e) => e.data.to)).toEqual(
        ["ready", "backlog"],
      );
      expect(await tracker.listStageChanges(project.id, "nope")).toEqual([]);
    });

    it("GivenQuestionsAskedOverTime_WhenListedCreatedSince_ThenOnlyThoseFromThenOnMatchingTheRest", async () => {
      const { tracker, project, ticket } = await setup();
      const first = await tracker.askQuestion(project.id, ticket.id, { text: "One?" }, "system");
      const second = await tracker.askQuestion(project.id, ticket.id, { text: "Two?" }, "system");
      await tracker.answerQuestion(first.id, "yes", "ui", "andy");
      const ids = async (filter: Parameters<typeof tracker.listQuestions>[0]) =>
        (await tracker.listQuestions(filter)).map((q) => q.id);
      expect(await ids({ projectId: project.id, createdSince: first.createdAt })).toEqual([
        first.id,
        second.id,
      ]);
      expect(
        await ids({ projectId: project.id, createdSince: "2999-01-01T00:00:00.000Z" }),
      ).toEqual([]);
      expect(
        await ids({ projectId: project.id, createdSince: first.createdAt, status: "open" }),
      ).toEqual([second.id]);
      expect(await ids({ projectId: "other", createdSince: first.createdAt })).toEqual([]);
    });

    it("GivenTicketsChangedBeforeAndAfterACutoff_WhenListedChangedSince_ThenOnlyTheLaterOnesComeBackByRank", async () => {
      const { tracker, project, ticket } = await setup();
      const old = await tracker.createTicket(project.id, { type: "chore", title: "Old" }, "andy");
      await new Promise((r) => setTimeout(r, 5));
      const since = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 5));
      const made = await tracker.createTicket(project.id, { type: "chore", title: "New" }, "andy");
      const moved = await tracker.updateTicket(
        project.id,
        ticket.id,
        { fields: { title: "First, renamed" } },
        "andy",
      );
      const archived = await tracker.updateTicket(
        project.id,
        made.id,
        { fields: { archived: true } },
        "andy",
      );
      const changed = await tracker.listTicketsChangedSince(project.id, since);
      expect(changed).toEqual([moved, archived]);
      expect(changed.map((t) => t.id)).not.toContain(old.id);
      expect(await tracker.listTicketsChangedSince(project.id, "2999-01-01T00:00:00.000Z")).toEqual(
        [],
      );
    });

    it("GivenAQuestion_WhenAnswered_ThenStatusAndHistoryUpdateAndASecondAnswerConflicts", async () => {
      const { tracker, project, ticket } = await setup();
      const q = await tracker.askQuestion(
        project.id,
        ticket.id,
        { text: "Which?", options: ["a", "b"] },
        "system",
      );
      expect(Question.parse(q)).toEqual(q);
      expect(q).toMatchObject({ status: "open", projectId: project.id, ticketId: ticket.id });
      expect(await tracker.getQuestion(q.id)).toEqual(q);
      expect(
        (await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).map((x) => x.id),
      ).toEqual([q.id]);

      const answered = await tracker.answerQuestion(q.id, "a", "ui", "andy");
      expect(answered).toMatchObject({ status: "answered", answer: "a", answeredVia: "ui" });
      expect(await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).toEqual([]);
      expect((await tracker.listQuestions({ projectId: project.id })).map((x) => x.id)).toEqual([
        q.id,
      ]);
      await rejectsWith(tracker.answerQuestion(q.id, "b", "ui", "andy"), "conflict");
      await rejectsWith(tracker.answerQuestion("nope", "b", "ui", "andy"), "not_found");

      const kinds = (await tracker.listEvents(project.id, ticket.id)).map((e) => e.kind);
      expect(kinds).toEqual(["created", "question_asked", "question_answered"]);
    });

    it("GivenARunsQuestions_WhenAskedTwice_ThenTheyAreWrittenOnceWithTheRunId", async () => {
      const { tracker, project, ticket } = await setup();
      const inputs = [{ text: "Which store?", options: ["a", "b"] }, { text: "Size?" }];
      const first = await tracker.askQuestions(
        project.id,
        ticket.id,
        inputs,
        "agent:run-7",
        "run-7",
      );
      expect(first.map((q) => q.text)).toEqual(["Which store?", "Size?"]);
      for (const q of first) {
        expect(Question.parse(q)).toEqual(q);
        expect(q).toMatchObject({ status: "open", runId: "run-7", ticketId: ticket.id });
      }
      const replay = await tracker.askQuestions(
        project.id,
        ticket.id,
        inputs,
        "agent:run-7",
        "run-7",
      );
      expect(replay.map((q) => q.id).sort()).toEqual(first.map((q) => q.id).sort());
      expect(await tracker.listQuestions({ ticketId: ticket.id })).toHaveLength(2);
      const asked = (await tracker.listEvents(project.id, ticket.id)).filter(
        (e) => e.kind === "question_asked",
      );
      expect(asked.map((e) => e.actor)).toEqual(["agent:run-7", "agent:run-7"]);
    });

    it("GivenAnInvalidQuestionInTheBatch_WhenAsked_ThenNoneAreWritten", async () => {
      const { tracker, project, ticket } = await setup();
      await expect(
        tracker.askQuestions(project.id, ticket.id, [{ text: "ok" }, { text: "" }], "system"),
      ).rejects.toThrow();
      expect(await tracker.listQuestions({ ticketId: ticket.id })).toEqual([]);
      await rejectsWith(
        tracker.askQuestions(project.id, "nope", [{ text: "?" }], "system"),
        "not_found",
      );
    });

    it("GivenAnOpenQuestion_WhenWithdrawn_ThenItIsKeptAsWithdrawnAndCannotBeAnswered", async () => {
      const { tracker, project, ticket } = await setup();
      const q = await tracker.askQuestion(project.id, ticket.id, { text: "Which?" }, "system");

      const withdrawn = await tracker.withdrawQuestion(q.id, "andy");
      expect(withdrawn).toMatchObject({ id: q.id, status: "withdrawn", answer: null });
      expect(await tracker.getQuestion(q.id)).toEqual(withdrawn);
      expect(await tracker.listQuestions({ ticketId: ticket.id, status: "open" })).toEqual([]);
      await rejectsWith(tracker.withdrawQuestion(q.id, "andy"), "conflict");
      await rejectsWith(tracker.answerQuestion(q.id, "a", "ui", "andy"), "conflict");
      await rejectsWith(tracker.withdrawQuestion("nope", "andy"), "not_found");

      const kinds = (await tracker.listEvents(project.id, ticket.id)).map((e) => e.kind);
      expect(kinds).toEqual(["created", "question_asked", "question_withdrawn"]);
    });

    // AI-73: the question format. Every store keeps context, choices and recommendation, on
    // questions and on refine's assumptions, and reads older questions back with the defaults.
    describe("question format (AI-73)", () => {
      const format = {
        context: "The board lists tickets. Nothing lists them today. The build needs one layout.",
        choices: [
          { label: "Columns", consequence: "One column per stage; wide screens only." },
          { label: "List", consequence: "One row per ticket; works on a phone." },
        ],
        recommendation: { answer: "List", reason: "Andy reads it on his phone." },
      };

      it("GivenAFormattedQuestion_WhenAskedReadAndAnswered_ThenEveryFormatFieldIsKept", async () => {
        const { tracker, project, ticket } = await setup();
        const asked = await tracker.askQuestion(
          project.id,
          ticket.id,
          { text: "Which layout should the board use?", options: ["Columns", "List"], ...format },
          "system",
        );
        expect(asked).toMatchObject(format);
        expect(await tracker.getQuestion(asked.id)).toEqual(asked);
        expect(await tracker.listQuestions({ ticketId: ticket.id })).toEqual([asked]);
        const answered = await tracker.answerQuestion(asked.id, "List", "mcp", "andy");
        expect(answered).toMatchObject(format);
        expect(await tracker.getQuestion(asked.id)).toEqual(answered);
      });

      it("GivenARunsFormattedQuestions_WhenAskedInABatch_ThenEachKeepsItsFormat", async () => {
        const { tracker, project, ticket } = await setup();
        const [q] = await tracker.askQuestions(
          project.id,
          ticket.id,
          [{ text: "Which layout should the board use?", ...format }],
          "agent:run-9",
          "run-9",
        );
        expect(await tracker.getQuestion(q!.id)).toMatchObject(format);
      });

      it("GivenAQuestionWithoutTheFormat_WhenRead_ThenTheFieldsAreEmpty", async () => {
        const { tracker, project, ticket } = await setup();
        const q = await tracker.askQuestion(project.id, ticket.id, { text: "Which?" }, "system");
        expect(await tracker.getQuestion(q.id)).toMatchObject({
          context: null,
          choices: [],
          recommendation: null,
        });
      });

      it("GivenAnAssumptionWithTheFormat_WhenStoredOnTheTicket_ThenItReadsBackWhole", async () => {
        const { tracker, project, ticket } = await setup();
        const assumption = Assumption.parse({
          id: "run-9-a1",
          text: "List",
          question: "Which layout should the board use?",
          options: ["Columns", "List"],
          cost: "direction",
          confidence: "unsure",
          demotedBy: "ticket_cap",
          runId: "run-9",
          createdAt: "2026-11-10T00:00:00.000Z",
          ...format,
        });
        await tracker.updateTicket(
          project.id,
          ticket.id,
          { fields: { refineAssumptions: [assumption] } },
          "system",
        );
        const read = await tracker.getTicket(project.id, ticket.id);
        expect(read?.refineAssumptions).toEqual([assumption]);
      });
    });
  });
}

export function executorContract(
  name: string,
  make: () => Promise<{ executor: Executor; request: (runId: string) => RunRequest }>,
): void {
  describe(`Executor contract: ${name}`, () => {
    it("starts a run and reports a valid status", async () => {
      const { executor, request } = await make();
      const handle = await executor.start(request("run-1"));
      expect(RunHandle.parse(handle).runId).toBe("run-1");
      const report = await executor.status(handle);
      expect(RunReport.parse(report).runId).toBe("run-1");
    });

    it("is idempotent by runId", async () => {
      const { executor, request } = await make();
      const a = await executor.start(request("run-2"));
      const b = await executor.start(request("run-2"));
      expect(b.externalId).toBe(a.externalId);
    });

    it("cancel leaves the run in a terminal state", async () => {
      const { executor, request } = await make();
      const handle = await executor.start(request("run-3"));
      await executor.cancel(handle);
      const { status } = await executor.status(handle);
      expect(["cancelled", "succeeded", "failed"]).toContain(status);
    });
  });
}

export interface QuotaStoreContractOptions {
  /** Timeout (ms) for the case that races two clears; see `RunStoreContractOptions` (AI-71). */
  raceTimeoutMs?: number;
}

export function quotaStoreContract(
  name: string,
  make: () => Promise<QuotaStore>,
  options: QuotaStoreContractOptions = {},
): void {
  /** A case that races two clears of one reading: gets the adapter's race timeout. */
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`QuotaStore contract: ${name}`, () => {
    const reading = (window: "5h" | "weekly", usedPct: number): QuotaReading => ({
      provider: "claude-sub",
      window,
      usedPct,
      resetsAt: "2026-11-08T17:00:00.000Z",
      source: "contract",
      takenAt: "2026-11-08T12:00:00.000Z",
      confidence: "high",
    });
    const byWindow = (a: QuotaReading, b: QuotaReading) => a.window.localeCompare(b.window);

    it("GivenTwoWindowsSaved_WhenLatestIsRead_ThenBothComeBackSchemaValid", async () => {
      const store = await make();
      const saved = [reading("5h", 10), reading("weekly", 20)];
      await store.save(saved);
      const latest = (await store.latest("claude-sub")).sort(byWindow);
      expect(latest).toEqual(saved);
      for (const r of latest) expect(QuotaReading.parse(r)).toEqual(r);
    });

    it("GivenAWindowIsSavedAgain_WhenLatestIsRead_ThenOnlyTheNewReadingRemains", async () => {
      const store = await make();
      await store.save([reading("5h", 10)]);
      await store.save([reading("5h", 55)]);
      const latest = await store.latest("claude-sub");
      expect(latest.find((r) => r.window === "5h")?.usedPct).toBe(55);
      expect(latest.filter((r) => r.window === "5h")).toHaveLength(1);
    });

    it("GivenReadingsForOneProvider_WhenAnotherIsRead_ThenItIsEmpty", async () => {
      const store = await make();
      await store.save([reading("5h", 10)]);
      expect(await store.latest("claude-api")).toEqual([]);
    });

    // AI-74: Andy clears a reading that holds auto-build at the reserve.
    const by = { by: "andy@example.com", at: "2026-11-08T12:30:00.000Z" };
    const held = { window: "5h" as const, takenAt: "2026-11-08T12:00:00.000Z" };

    it("GivenAStoredReading_WhenDiscarded_ThenItIsMarkedAndAClearIsRecorded", async () => {
      const store = await make();
      await store.save([reading("5h", 90), reading("weekly", 20)]);
      const clears = await store.discard("claude-sub", [held], by);
      expect(clears).toEqual([
        {
          id: quotaClearId("claude-sub", "5h", held.takenAt),
          provider: "claude-sub",
          window: "5h",
          usedPct: 90,
          readingTakenAt: held.takenAt,
          by: by.by,
          at: by.at,
        },
      ]);
      for (const c of clears) expect(QuotaClear.parse(c)).toEqual(c);
      const latest = await store.latest("claude-sub");
      expect(latest.find((r) => r.window === "5h")?.discarded).toEqual(by);
      expect(latest.find((r) => r.window === "weekly")?.discarded).toBeUndefined();
    });

    it("GivenADiscardedReading_WhenDiscardedAgain_ThenNothingIsCleared", async () => {
      const store = await make();
      await store.save([reading("5h", 90)]);
      await store.discard("claude-sub", [held], by);
      expect(
        await store.discard("claude-sub", [held], { ...by, at: "2026-11-08T13:00:00.000Z" }),
      ).toEqual([]);
      expect(await store.clearsSince("claude-sub", "2026-11-08T00:00:00.000Z", 10)).toHaveLength(1);
    });

    it("GivenANewerReadingWasSaved_WhenTheOldOneIsDiscarded_ThenNothingIsCleared", async () => {
      const store = await make();
      await store.save([{ ...reading("5h", 40), takenAt: "2026-11-08T12:10:00.000Z" }]);
      expect(await store.discard("claude-sub", [held], by)).toEqual([]);
      expect((await store.latest("claude-sub"))[0]?.discarded).toBeUndefined();
    });

    it("GivenADiscardedReading_WhenTheNextIsSaved_ThenItReplacesItAndTheClearIsKept", async () => {
      const store = await make();
      await store.save([reading("5h", 90)]);
      await store.discard("claude-sub", [held], by);
      await store.save([{ ...reading("5h", 40), takenAt: "2026-11-08T13:00:00.000Z" }]);
      const [latest] = await store.latest("claude-sub");
      expect(latest).toMatchObject({ usedPct: 40 });
      expect(latest?.discarded).toBeUndefined();
      const kept = await store.clearsSince("claude-sub", "2026-11-08T00:00:00.000Z", 10);
      expect(kept.map((c) => c.usedPct)).toEqual([90]);
    });

    it("GivenClearsAtDifferentTimes_WhenReadSince_ThenNewestFirstWithinTheLimit", async () => {
      const store = await make();
      const at = (h: number) => `2026-11-08T${String(h).padStart(2, "0")}:00:00.000Z`;
      for (const h of [10, 11, 12]) {
        await store.save([{ ...reading("5h", 90), takenAt: at(h) }]);
        await store.discard("claude-sub", [{ window: "5h", takenAt: at(h) }], { ...by, at: at(h) });
      }
      const since = await store.clearsSince("claude-sub", at(11), 10);
      expect(since.map((c) => c.at)).toEqual([at(12), at(11)]);
      expect(await store.clearsSince("claude-sub", at(0), 1)).toHaveLength(1);
      expect(await store.clearsSince("claude-api", at(0), 10)).toEqual([]);
    });

    itRaces("GivenTwoConcurrentClears_WhenApplied_ThenExactlyOneClearIsMade", async () => {
      const store = await make();
      await store.save([reading("5h", 90)]);
      const results = await Promise.all([
        store.discard("claude-sub", [held], by),
        store.discard("claude-sub", [held], { ...by, at: "2026-11-08T12:30:01.000Z" }),
      ]);
      expect(results.flat()).toHaveLength(1);
      expect(await store.clearsSince("claude-sub", "2026-11-08T00:00:00.000Z", 10)).toHaveLength(1);
    });
  });
}

/**
 * CodeHost suite. `knownRepo` must exist with the App installed; `unknownRepo` must not (or
 * not have the App). The GitHub adapter runs this against a real repo locally (ADR-0041).
 */
export function codeHostContract(
  name: string,
  make: () => Promise<{ host: CodeHost; knownRepo: string; unknownRepo: string }>,
  /** `proposals`: also open real PRs on `knownRepo` (fakes only; the live suite must not). */
  options: { proposals?: boolean } = {},
): void {
  describe(`CodeHost contract: ${name}`, () => {
    it("GivenAnInstalledRepo_WhenRead_ThenItsCanonicalDetailsAreReturned", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo);
      expect(repo).not.toBeNull();
      expect(Repo.parse(repo)).toEqual(repo);
      expect(repo!.fullName.toLowerCase()).toBe(knownRepo.toLowerCase());
    });

    it("GivenADifferentlyCasedName_WhenRead_ThenTheSameRepoIsReturned", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo.toUpperCase());
      expect(repo?.fullName.toLowerCase()).toBe(knownRepo.toLowerCase());
    });

    it("GivenARepoWithoutTheApp_WhenRead_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.getRepo(unknownRepo)).toBeNull();
    });

    const itProposes = options.proposals ? it : it.skip;
    const proposal = {
      branch: "brief/contract-test",
      path: "docs/product/brief.md",
      content: "x",
      message: "x",
      title: "x",
      body: "",
    };

    itProposes(
      "GivenAnInstalledRepo_WhenAFileIsProposed_ThenAPrOnThatBranchComesBack",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, proposal);
        expect(pr).toMatchObject({ branch: proposal.branch });
        expect(pr!.number).toBeGreaterThan(0);
        expect(() => new URL(pr!.url)).not.toThrow();
      },
    );

    itProposes("GivenAnExistingBranch_WhenProposedAgain_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await host.proposeFile(knownRepo, proposal);
      await expect(host.proposeFile(knownRepo, proposal)).rejects.toThrow();
    });

    itProposes(
      "GivenExtraFiles_WhenProposed_ThenOnePrComesBackAndAnExtraUnderGithubThrows",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, {
          ...proposal,
          branch: "brief/contract-extra",
          extraFiles: [{ path: "docs/product/research.md", content: "x" }],
        });
        expect(pr).toMatchObject({ branch: "brief/contract-extra" });
        await expect(
          host.proposeFile(knownRepo, {
            ...proposal,
            branch: "brief/contract-extra-2",
            extraFiles: [{ path: ".github/workflows/x.yml", content: "x" }],
          }),
        ).rejects.toThrow();
      },
    );

    itProposes(
      "GivenAProposedFile_WhenOpenPrsAreListedByItsBranchPrefix_ThenItIsListedAndOthersAreNot",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, { ...proposal, branch: "brief/list-test" });
        const found = await host.listOpenPullRequests(knownRepo, "brief/list-");
        expect(found?.map((p) => p.number)).toContain(pr!.number);
        expect(await host.listOpenPullRequests(knownRepo, "other/")).toEqual([]);
      },
    );

    itProposes("GivenAPathUnderGithub_WhenProposed_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await expect(
        host.proposeFile(knownRepo, { ...proposal, path: ".github/workflows/x.yml" }),
      ).rejects.toThrow();
    });

    itProposes(
      "GivenAnOpenProposal_WhenClosed_ThenItIsNoLongerListedAndASecondCloseIsFalse",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, { ...proposal, branch: "brief/close-test" });
        const head = (await host.listPullRequestCommits(knownRepo, pr!.number)).items.at(-1)!.sha;
        expect(await host.closeProposal(knownRepo, pr!.number, "f".repeat(40), "moved")).toBe(
          false,
        );
        expect(await host.closeProposal(knownRepo, pr!.number, head, "Superseded")).toBe(true);
        const found = await host.listOpenPullRequests(knownRepo, "brief/close-");
        expect(found?.map((p) => p.number)).not.toContain(pr!.number);
        expect(await host.closeProposal(knownRepo, pr!.number, head, "again")).toBe(false);
      },
    );

    it("GivenARepoWithoutTheApp_WhenAProposalIsClosed_ThenFalse", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.closeProposal(unknownRepo, 1, "a".repeat(40), "x")).toBe(false);
    });

    it("GivenAPrTheAppDidNotPropose_WhenClosed_ThenFalse", async () => {
      const { host, knownRepo } = await make();
      expect(await host.closeProposal(knownRepo, 987_654, "a".repeat(40), "x")).toBe(false);
    });

    it("GivenARepoWithoutTheApp_WhenOpenPrsAreListed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.listOpenPullRequests(unknownRepo, "brief/")).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenAFileIsProposed_ThenNullAndNothingOpens", async () => {
      const { host, unknownRepo } = await make();
      const proposal = {
        branch: "brief/contract-test",
        path: "docs/product/brief.md",
        content: "x",
        message: "x",
        title: "x",
        body: "",
      };
      expect(await host.proposeFile(unknownRepo, proposal)).toBeNull();
    });

    const baseline = {
      branch: "baseline/contract-test",
      files: [{ path: "docs/contract-test.md", content: "x" }],
      message: "x",
      title: "x",
      body: "",
    };

    itProposes(
      "GivenAnInstalledRepo_WhenABaselineIsProposed_ThenAPrOnThatBranchComesBack",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFiles(knownRepo, baseline);
        expect(pr).toMatchObject({ branch: baseline.branch });
        expect(pr!.number).toBeGreaterThan(0);
      },
    );

    itProposes("GivenAnExistingBaselineBranch_WhenProposedAgain_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await host.proposeFiles(knownRepo, baseline);
      await expect(host.proposeFiles(knownRepo, baseline)).rejects.toThrow();
    });

    it("GivenANestedWorkflowOrOtherAgentPath_WhenABaselineIsProposed_ThenItThrows", async () => {
      // ADR-0202: top-level workflow files and `.claude/settings.json` are allowed; nothing else there.
      const { host, knownRepo } = await make();
      for (const path of [".github/workflows/sub/ci.yml", ".claude/settings.local.json"]) {
        await expect(
          host.proposeFiles(knownRepo, { ...baseline, files: [{ path, content: "x" }] }),
        ).rejects.toThrow();
      }
    });

    it("GivenARepoWithoutTheApp_WhenABaselineIsProposed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.proposeFiles(unknownRepo, baseline)).toBeNull();
    });

    it("GivenARepo_WhenItsAppAccessIsRead_ThenAccessOrNullComesBack", async () => {
      // AI-563: whether the installation accepted workflows, and where to accept it.
      const { host, knownRepo, unknownRepo } = await make();
      const access = await host.appAccess(knownRepo);
      expect(typeof access?.workflows).toBe("boolean");
      expect(access?.acceptUrl).toMatch(/^https:\/\//);
      expect(await host.appAccess(unknownRepo)).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenASettingIsRead_ThenAStatusComesBack", async () => {
      const { host, knownRepo } = await make();
      const read = await host.readRepoSetting(knownRepo, "labels/no-such-label-contract-test");
      expect(read?.status).toBeGreaterThanOrEqual(200);
    });

    it("GivenAnUnsafeSubpathOrUnknownRepo_WhenASettingIsRead_ThenItThrowsOrIsNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      await expect(host.readRepoSetting(knownRepo, "../../orgs/x")).rejects.toThrow();
      expect(await host.readRepoSetting(unknownRepo, "")).toBeNull();
    });

    it("GivenARepo_WhenItsDependencyAlertsAreListed_ThenAListingOrNullComesBack", async () => {
      // AI-498: a listing (or a reason it couldn't be read) for a known repo; null for unknown.
      const { host, knownRepo, unknownRepo } = await make();
      const listing = await host.listDependencyAlerts(knownRepo);
      expect(DependencyAlertListing.safeParse(listing).success).toBe(true);
      expect(await host.listDependencyAlerts(unknownRepo)).toBeNull();
    });

    it("GivenARepo_WhenItsImageScanFindingsAreListed_ThenAListingOrNullComesBack", async () => {
      // AI-618: a listing (or a reason it couldn't be read) for a known repo; null for unknown.
      const { host, knownRepo, unknownRepo } = await make();
      const listing = await host.listImageScanFindings(knownRepo);
      expect(ImageScanListing.safeParse(listing).success).toBe(true);
      expect(await host.listImageScanFindings(unknownRepo)).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenItsDefaultBranchIsRead_ThenItsTipShaComesBack", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo);
      expect(await host.branchSha(knownRepo, repo!.defaultBranch)).toMatch(/^[0-9a-f]{40}$/);
    });

    it("GivenAMissingBranchOrRepo_WhenItsTipIsRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.branchSha(knownRepo, "no-such-branch-zz")).toBeNull();
      expect(await host.branchSha(unknownRepo, "main")).toBeNull();
    });

    it("GivenAMalformedName_WhenRead_ThenNull", async () => {
      const { host } = await make();
      expect(await host.getRepo("../etc/passwd")).toBeNull();
      expect(await host.getRepo("no-slash")).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenListingInstalledRepos_ThenItIsListed", async () => {
      const { host, knownRepo } = await make();
      const repos = await host.listInstalledRepos();
      repos.forEach((r) => expect(Repo.parse(r)).toEqual(r));
      expect(repos.map((r) => r.fullName.toLowerCase())).toContain(knownRepo.toLowerCase());
    });

    it("GivenAnInstalledRepo_WhenATokenIsIssued_ThenItIsValidForAboutAnHour", async () => {
      const { host, knownRepo } = await make();
      const token = await host.issueRepoToken(knownRepo);
      expect(RepoToken.parse(token)).toEqual(token);
      const ms = Date.parse(token!.expiresAt) - Date.now();
      expect(ms).toBeGreaterThan(30 * 60 * 1000);
      expect(ms).toBeLessThanOrEqual(61 * 60 * 1000);
    });

    it("GivenARepoWithoutTheApp_WhenATokenIsRequested_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.issueRepoToken(unknownRepo)).toBeNull();
      expect(await host.issueRepoToken("../x")).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenAWorkflowIsDispatched_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.dispatchWorkflow(unknownRepo, "agent-run.yml", {})).toBeNull();
      expect(await host.dispatchWorkflow("../x", "agent-run.yml", {})).toBeNull();
    });

    it("GivenAnUnknownWorkflowRun_WhenRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.getWorkflowRun(knownRepo, "999999999999")).toBeNull();
      expect(await host.getWorkflowRun(unknownRepo, "1")).toBeNull();
    });

    it("GivenAnUnknownPullRequest_WhenRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.getPullRequest(knownRepo, 999_999_999)).toBeNull();
      expect(await host.getPullRequest(unknownRepo, 1)).toBeNull();
    });

    it("GivenAMissingFile_WhenRead_ThenNull", async () => {
      const { host, knownRepo } = await make();
      expect(await host.readFile(knownRepo, "no/such/file.txt", "main")).toBeNull();
    });

    it("GivenAMissingFolder_WhenListed_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.listFiles(knownRepo, "no/such/folder", "main")).toBeNull();
      expect(await host.listFiles(unknownRepo, "docs", "main")).toBeNull();
    });

    it("GivenAnUnknownRepo_WhenItsTreeIsListed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.listTree(unknownRepo, "main")).toBeNull();
    });
  });
}

/** CodeEventLog suite. Every test uses fresh delivery IDs, so it can share a store. */
export function codeEventLogContract(name: string, make: () => Promise<CodeEventLog>): void {
  describe(`CodeEventLog contract: ${name}`, () => {
    const event = (deliveryId: string, title = "Add thing"): CodeHostEvent => ({
      kind: "pull_request",
      deliveryId,
      projectId: "ai",
      repo: "owner/repo",
      action: "opened",
      receivedAt: "2026-11-02T12:00:00.000Z",
      pullRequest: {
        number: 7,
        state: "open",
        draft: false,
        title,
        bodyFirstLine: "AI-7",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "m1.5/github-app",
        headSha: "abc123",
        baseRef: "main",
        url: "https://github.com/owner/repo/pull/7",
      },
    });

    it("GivenANewDelivery_WhenRecorded_ThenItIsStoredUnchanged", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      expect(await log.record(event(id))).toBe("recorded");
      const read = await log.get(id);
      expect(read).toEqual(event(id));
      expect(CodeHostEvent.parse(read)).toEqual(read);
    });

    it("GivenARecordedDelivery_WhenReplayed_ThenItIsANoOpAndTheFirstRecordStays", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      await log.record(event(id));
      expect(await log.record(event(id, "Changed on replay"))).toBe("duplicate");
      expect(await log.get(id)).toEqual(event(id));
    });

    it("GivenConcurrentDeliveriesWithOneId_WhenRecorded_ThenExactlyOneIsRecorded", async () => {
      const log = await make();
      const id = crypto.randomUUID();
      const results = await Promise.all([1, 2, 3].map(() => log.record(event(id))));
      expect(results.filter((r) => r === "recorded")).toHaveLength(1);
    });

    it("GivenEachEventKind_WhenRecorded_ThenItRoundTrips", async () => {
      const log = await make();
      const base = {
        projectId: "ai",
        repo: "owner/repo",
        action: "completed",
        receivedAt: "2026-11-02T12:00:00.000Z",
      };
      const check: CodeHostEvent = {
        ...base,
        kind: "check_run",
        deliveryId: crypto.randomUUID(),
        checkRun: {
          id: "1",
          name: "check",
          status: "completed",
          conclusion: "success",
          headSha: "abc123",
          url: "https://github.com/owner/repo/runs/1",
          pullRequestNumbers: [7],
        },
      };
      const workflow: CodeHostEvent = {
        ...base,
        kind: "workflow_run",
        deliveryId: crypto.randomUUID(),
        workflowRun: {
          id: "2",
          name: "CI",
          trigger: "pull_request",
          status: "completed",
          conclusion: null,
          headBranch: null,
          headSha: "abc123",
          url: "https://github.com/owner/repo/actions/runs/2",
        },
      };
      for (const e of [check, workflow]) {
        await log.record(e);
        expect(await log.get(e.deliveryId)).toEqual(e);
      }
    });

    it("GivenAnUnknownDelivery_WhenRead_ThenNull", async () => {
      const log = await make();
      expect(await log.get(crypto.randomUUID())).toBeNull();
    });
  });
}

/** Options for a RunStore adapter's contract run. */
export interface RunStoreContractOptions {
  /**
   * Timeout (ms) for each case that races two updates on one run. Unset: the test runner's
   * default. An adapter whose store resolves contention slowly sets it, with a comment giving the
   * measured cause (AI-71).
   */
  raceTimeoutMs?: number;
}

/**
 * RunStore suite. Every test makes runs under a random project id, so it can share a store
 * (e.g. the Firestore emulator).
 */
export function runStoreContract(
  name: string,
  make: () => Promise<RunStore>,
  options: RunStoreContractOptions = {},
): void {
  /** A case that races two updates on one run: gets the adapter's race timeout. */
  const itRaces = (title: string, fn: () => Promise<void>) => it(title, fn, options.raceTimeoutMs);

  describe(`RunStore contract: ${name}`, () => {
    const newRun = (projectId: string, ticketId = "t1"): NewRun => ({
      projectId,
      ticketId,
      step: "refine",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
      deadline: "2026-11-04T13:00:00.000Z",
      prompt: "Read the ticket.",
      maxTurns: 30,
    });
    const project = () => `p${crypto.randomUUID().slice(0, 8)}`;

    it("GivenANewRun_WhenCreated_ThenItIsQueuedAndReadBackUnchanged", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      expect(Run.parse(run)).toEqual(run);
      expect(run.status).toBe("queued");
      expect(run.createdAt).not.toBeNull();
      expect(await store.get(run.id)).toEqual(run);
    });

    it("GivenACostPatch_WhenUpdated_ThenUsageAndQuotaDeltaAreStored", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      expect(run.usage).toBeNull();
      const usage = {
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        turns: 5,
        wallMs: 6,
      };
      const quotaDelta = { "5h": 1.5, weekly: null };
      await store.update(run.id, { status: "succeeded", usage, quotaDelta }, ["queued"]);
      expect(await store.get(run.id)).toMatchObject({ usage, quotaDelta });
    });

    it("GivenAnIntegrateVerdict_WhenUpdated_ThenItIsReadBackAndListedForTheTicket", async () => {
      const store = await make();
      const p = project();
      const run = await store.create({ ...newRun(p, "e"), step: "integrate" });
      expect(run.integrateVerdict).toBeNull();
      await store.update(run.id, { status: "succeeded", integrateVerdict: "fail" }, ["queued"]);
      expect((await store.get(run.id))?.integrateVerdict).toBe("fail");
      const listed = await store.listForTicket(p, "e", "integrate");
      expect(listed.map((r) => r.integrateVerdict)).toEqual(["fail"]);
    });

    it("GivenAnUnknownId_WhenRead_ThenNull", async () => {
      expect(await (await make()).get(crypto.randomUUID())).toBeNull();
    });

    it("GivenRunsOnTwoTickets_WhenListedForOne_ThenOnlyItsRunsNewestFirst", async () => {
      const store = await make();
      const p = project();
      const first = await store.create(newRun(p, "a"));
      await new Promise((r) => setTimeout(r, 5));
      const second = await store.create(newRun(p, "a"));
      await store.create(newRun(p, "b"));
      const ids = (await store.listForTicket(p, "a")).map((r) => r.id);
      expect(ids).toEqual([second.id, first.id]);
    });

    it("GivenRunsOfTwoSteps_WhenListedForOneStep_ThenOnlyThatStepsRuns", async () => {
      const store = await make();
      const p = project();
      const refine = await store.create(newRun(p, "a"));
      await store.create({ ...newRun(p, "a"), step: "build" });
      expect((await store.listForTicket(p, "a", "refine")).map((r) => r.id)).toEqual([refine.id]);
      expect(await store.listForTicket(p, "b", "refine")).toEqual([]);
    });

    it("GivenQueuedAndFinishedRuns_WhenListingActive_ThenOnlyQueuedOrRunning", async () => {
      const store = await make();
      const p = project();
      const queued = await store.create(newRun(p));
      const done = await store.create(newRun(p));
      await store.update(done.id, { status: "succeeded" }, ["queued"]);
      expect((await store.listActive(p)).map((r) => r.id)).toEqual([queued.id]);
    });

    it("GivenRunsEndedInAndOutOfAWindow_WhenListingEndedBetween_ThenOnlyThoseInsideAndCapped", async () => {
      const store = await make();
      const p = project();
      const end = async (endedAt: string, projectId = p) => {
        const run = await store.create(newRun(projectId));
        return store.update(run.id, { status: "failed", endedAt }, ["queued"]);
      };
      await end("2026-11-03T23:59:59.000Z");
      const early = await end("2026-11-04T01:00:00.000Z");
      const late = await end("2026-11-04T02:00:00.000Z");
      await end("2026-11-04T01:30:00.000Z", project());
      await store.create(newRun(p));
      const from = "2026-11-04T00:00:00.000Z";
      const to = "2026-11-05T00:00:00.000Z";
      const all = await store.listEndedBetween(p, from, to, 10);
      expect(all.runs.map((r) => r.id)).toEqual([late.id, early.id]);
      expect(all.complete).toBe(true);
      const capped = await store.listEndedBetween(p, from, to, 1);
      expect(capped.runs.length).toBeLessThanOrEqual(1);
      expect(capped.complete).toBe(false);
    });

    it("GivenAQueuedRun_WhenUpdatedFromQueued_ThenOnlyThePatchedFieldsChange", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const updated = await store.update(
        run.id,
        { status: "running", startedAt: "2026-11-04T12:01:00.000Z" },
        ["queued"],
      );
      expect(updated).toEqual({ ...run, status: "running", startedAt: "2026-11-04T12:01:00.000Z" });
      expect(await store.get(run.id)).toEqual(updated);
    });

    it("GivenAFinishedRun_WhenUpdatedFromActive_ThenConflictAndNothingChanges", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const done = await store.update(run.id, { status: "succeeded", summary: "ok" }, ["queued"]);
      await rejectsWith(
        store.update(run.id, { status: "failed" }, ["queued", "running"]),
        "conflict",
      );
      expect(await store.get(run.id)).toEqual(done);
    });

    it("GivenAnUnknownRun_WhenUpdated_ThenNotFound", async () => {
      const store = await make();
      await rejectsWith(
        store.update(crypto.randomUUID(), { status: "failed" }, ["queued"]),
        "not_found",
      );
    });

    itRaces(
      "GivenTwoConcurrentMergeClaimsOnOneHead_WhenApplied_ThenOneWinsAndANewHeadCanClaim",
      async () => {
        const store = await make();
        const run = await store.create(newRun(project()));
        await store.update(run.id, { status: "succeeded" }, ["queued"]);
        const results = await Promise.allSettled([
          store.update(run.id, { mergeAttemptedSha: "a" }, ["succeeded"]),
          store.update(run.id, { mergeAttemptedSha: "a" }, ["succeeded"]),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const next = await store.update(run.id, { mergeAttemptedSha: "b" }, ["succeeded"]);
        expect(next.mergeAttemptedSha).toBe("b");
      },
    );

    itRaces("GivenTwoConcurrentUpdatesFromQueued_WhenApplied_ThenExactlyOneWins", async () => {
      const store = await make();
      const run = await store.create(newRun(project()));
      const results = await Promise.allSettled([
        store.update(run.id, { status: "succeeded" }, ["queued"]),
        store.update(run.id, { status: "failed" }, ["queued"]),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });
  });
}

export function watchdogQueueContract(name: string, make: () => Promise<WatchdogQueue>): void {
  describe(`WatchdogQueue contract: ${name}`, () => {
    const runId = () => `run-${crypto.randomUUID()}`;
    const at = "2026-11-04T13:00:00.000Z";

    it("GivenANewRun_WhenScheduled_ThenScheduled", async () => {
      expect(await (await make()).schedule({ runId: runId(), at })).toBe("scheduled");
    });

    it("GivenAScheduledRun_WhenScheduledAgain_ThenDuplicate", async () => {
      const queue = await make();
      const id = runId();
      await queue.schedule({ runId: id, at });
      expect(await queue.schedule({ runId: id, at: "2026-11-04T14:00:00.000Z" })).toBe("duplicate");
    });

    it("GivenAnInvalidRunId_WhenScheduled_ThenRejected", async () => {
      await expect((await make()).schedule({ runId: "a/b", at })).rejects.toThrow();
    });

    it("GivenALeaseCheck_WhenScheduledTwiceForOneTime_ThenDuplicate_AndANewTimeSchedules", async () => {
      const queue = await make();
      const id = runId();
      expect(await queue.scheduleCheck({ kind: "lease", runId: id, at })).toBe("scheduled");
      expect(await queue.scheduleCheck({ kind: "lease", runId: id, at })).toBe("duplicate");
      expect(
        await queue.scheduleCheck({ kind: "lease", runId: id, at: "2026-11-04T13:05:00.000Z" }),
      ).toBe("scheduled");
    });

    it("GivenARunnerAwayCheck_WhenScheduledTwiceInOneMinute_ThenDuplicate", async () => {
      const queue = await make();
      const runnerId = runId();
      expect(await queue.scheduleCheck({ kind: "runner_away", runnerId, at })).toBe("scheduled");
      expect(
        await queue.scheduleCheck({
          kind: "runner_away",
          runnerId,
          at: "2026-11-04T13:00:30.000Z",
        }),
      ).toBe("duplicate");
    });

    it("GivenAVerifyingCheck_WhenScheduledTwiceForOneTime_ThenDuplicate_AndANewTimeSchedules", async () => {
      const queue = await make();
      const ticketId = runId();
      const check = { kind: "verifying" as const, projectId: "ai", ticketId, at };
      expect(await queue.scheduleCheck(check)).toBe("scheduled");
      expect(await queue.scheduleCheck(check)).toBe("duplicate");
      expect(await queue.scheduleCheck({ ...check, at: "2026-11-04T15:00:00.000Z" })).toBe(
        "scheduled",
      );
    });

    it("GivenAnInvalidSubject_WhenACheckIsScheduled_ThenRejected", async () => {
      await expect(
        (await make()).scheduleCheck({ kind: "lease", runId: "a/b", at }),
      ).rejects.toThrow();
      await expect(
        (await make()).scheduleCheck({
          kind: "verifying",
          projectId: "ai",
          ticketId: "a/b",
          at,
        }),
      ).rejects.toThrow();
    });
  });
}

/**
 * Evaluator contract (M1.17: Agent evals v1). `make` gets cases to script: `pass` runs and
 * passes, `fail` runs with one failed check, `error` gives no usable output.
 */
export function evaluatorContract(
  name: string,
  make: (script: Record<string, "pass" | "fail" | "error">) => Promise<Evaluator>,
): void {
  describe(`Evaluator contract: ${name}`, () => {
    it("returns one valid result per case, in request order", async () => {
      const evaluator = await make({ b: "fail", a: "pass", c: "error" });
      const run = await evaluator.runSuite("suite", { caseIds: ["b", "a", "c"], maxCases: 5 });
      expect(run.suite).toBe("suite");
      expect(run.cases.map((r) => EvalCaseResult.parse(r).caseId)).toEqual(["b", "a", "c"]);
    });

    it("passes only a case that ran with no failures", async () => {
      const evaluator = await make({ a: "pass", b: "fail", c: "error" });
      const run = await evaluator.runSuite("suite", { caseIds: ["a", "b", "c"], maxCases: 5 });
      const [a, b, c] = run.cases;
      expect(a).toMatchObject({ status: "ran", passed: true, failures: [] });
      expect(b).toMatchObject({ status: "ran", passed: false });
      expect(b!.failures.length).toBeGreaterThan(0);
      expect(c).toMatchObject({ status: "error", passed: false });
    });

    it("refuses more cases than the cap before running any", async () => {
      const evaluator = await make({ a: "pass", b: "pass" });
      await expect(
        evaluator.runSuite("suite", { caseIds: ["a", "b"], maxCases: 1 }),
      ).rejects.toMatchObject({ name: "EvalCapError" });
    });

    it("runs nothing for no cases", async () => {
      const evaluator = await make({});
      const run = await evaluator.runSuite("suite", { caseIds: [], maxCases: 1 });
      expect(run.cases).toEqual([]);
    });
  });
}
export * from "./exports.gen";
