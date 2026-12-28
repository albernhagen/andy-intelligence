import { describe, expect, it } from "vitest";
import { Assumption, Project, Question, Stage, Ticket, TicketEvent } from "../entities";
import type { WorkTracker, WorkTrackerError } from "../ports";

const uniqueKey = () => `T${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;

/** Asserts a promise rejects with a `WorkTrackerError` of this code (shared with the RunStore suite). */
export async function rejectsWith(promise: Promise<unknown>, code: WorkTrackerError["code"]) {
  await expect(promise).rejects.toMatchObject({ name: "WorkTrackerError", code });
}

/**
 * Every test makes its own project with a random key, so the suite can run against a shared
 * store (e.g. the Firestore emulator) without cleanup.
 * @public Used by @andy/store through `exports.gen.ts`, which knip doesn't follow.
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

    it("GivenBlockedTickets_WhenListedByOneBlocker_ThenOnlyTheTicketsItBlocksReturn", async () => {
      const { tracker, project, ticket } = await setup();
      const make = (title: string, blockedBy: string[]) =>
        tracker.createTicket(project.id, { title, blockedBy }, "andy");
      const held = await make("Held", [ticket.key, "AI-900"]);
      await make("Other blocker", ["AI-900"]);
      await make("Free", []);
      const found = await tracker.listTickets(project.id, { blockedBy: ticket.key });
      expect(found.map((t) => t.id)).toEqual([held.id]);
      expect(
        await tracker.listTickets(project.id, { blockedBy: ticket.key, needsAttention: true }),
      ).toEqual([]);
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

    it("GivenAFlagRaisedTwice_WhenNeedsYouRaisesAreListed_ThenOnlyTheRaiseTimesComeBackOldestFirst", async () => {
      const { tracker, project, ticket } = await setup();
      expect(await tracker.listNeedsYouRaises(project.id, ticket.id)).toEqual([]);
      const flag = (needsAttention: boolean) =>
        tracker.updateTicket(project.id, ticket.id, { fields: { needsAttention } }, "andy");
      await tracker.updateTicket(project.id, ticket.id, { fields: { title: "Renamed" } }, "andy");
      await flag(true);
      await flag(false);
      await flag(true);
      const raises = (await tracker.listEvents(project.id, ticket.id))
        .filter(
          (e) =>
            e.kind === "fields_changed" &&
            (e.data.diff as { needsAttention?: { to: unknown } }).needsAttention?.to === true,
        )
        .map((e) => e.createdAt);
      expect(raises).toHaveLength(2);
      expect(await tracker.listNeedsYouRaises(project.id, ticket.id)).toEqual(raises);
      expect(await tracker.listNeedsYouRaises(project.id, "nope")).toEqual([]);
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

    it("GivenAnAnsweredQuestion_WhenReopened_ThenItIsOpenAgainWithNoAnswer", async () => {
      const { tracker, project, ticket } = await setup();
      const q = await tracker.askQuestion(
        project.id,
        ticket.id,
        { text: "Which?", cost: "direction" },
        "system",
      );
      await rejectsWith(tracker.reopenQuestion(q.id, "andy"), "conflict");
      await tracker.answerQuestion(q.id, "a", "ui", "autopilot");

      const reopened = await tracker.reopenQuestion(q.id, "andy");
      expect(reopened).toMatchObject({
        id: q.id,
        status: "open",
        answer: null,
        answeredVia: null,
        answeredAt: null,
        cost: "direction",
      });
      expect(await tracker.getQuestion(q.id)).toEqual(reopened);
      await rejectsWith(tracker.reopenQuestion("nope", "andy"), "not_found");
      const kinds = (await tracker.listEvents(project.id, ticket.id)).map((e) => e.kind);
      expect(kinds).toEqual([
        "created",
        "question_asked",
        "question_answered",
        "question_reopened",
      ]);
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
