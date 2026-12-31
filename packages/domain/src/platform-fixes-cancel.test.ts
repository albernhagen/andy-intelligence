import { InMemoryWorkTracker, type Run, type RunFailure, type Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyFailure } from "./failure-cause";
import { PlatformFixes, isPlatformFix } from "./platform-fixes";
import { NO_PULL_REQUEST_ERROR } from "./runs/shared";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-08T12:00:00.000Z");

const published = (why: string) =>
  `The publish job failure: the change was not pushed or no PR was opened (${why}).`;

// AI-1464: a cancelled platform fix hands the ticket back when a new try would be refused again.
describe("a cancelled platform fix", () => {
  let tracker: InMemoryWorkTracker;
  let ai: string;
  let medi: string;
  let start: ReturnType<typeof vi.fn>;
  let history: Run[];
  let active: Run[];
  let fixes: PlatformFixes;
  /** What `waiter` looked like each time the build queue was woken. */
  let woken: boolean[];
  let waiter: Ticket | null;
  let service: TicketService;

  const reload = async (t: Ticket) => (await tracker.getTicket(t.projectId, t.id))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    ai = (await tracker.createProject({ name: "AI", key: "AI", repos: ["a/ai"] })).id;
    medi = (await tracker.createProject({ name: "MEDI", key: "MEDI", repos: ["a/medi"] })).id;
    for (const id of [ai, medi]) {
      await tracker.updateProject(id, { buildEnabled: true, autoBuild: true });
    }
    start = vi.fn(async () => ({}));
    history = [];
    active = [];
    woken = [];
    waiter = null;
    service = new TicketService(
      tracker,
      null,
      async () => {
        if (waiter) woken.push((await reload(waiter)).needsAttention);
      },
      () => NOW,
    );
    fixes = new PlatformFixes(
      tracker,
      () => service,
      { start, activeForTicket: async () => active } as never,
      { listForTicket: async (_, ticketId) => history.filter((r) => r.ticketId === ticketId) },
      ai,
      () => NOW,
    );
  });

  /** A ticket of `projectId` whose build failed, waiting on the fix that failure filed. */
  async function waiting(projectId: string, failure: RunFailure, error: string | null = null) {
    const t = await tracker.createTicket(projectId, { title: "Add the API" }, "system");
    const run = {
      id: "run-1",
      projectId,
      ticketId: t.id,
      step: "build",
      attempt: 1,
      links: {},
      failure,
      error,
    } as Run;
    history = [run];
    const key = await fixes.failed(run);
    const fix = (await tracker.listTickets(ai)).find(isPlatformFix)!;
    start.mockClear();
    return { ticket: t, key, fix };
  }

  const cancel = async (fix: Ticket) =>
    fixes.closed(
      await tracker.updateTicket(
        ai,
        fix.id,
        { fields: {}, stage: { to: "cancelled", forced: true, reason: null } },
        "system",
      ),
    );

  const refusedEdit = () =>
    classifyFailure({ step: "build", error: NO_PULL_REQUEST_ERROR, deniedEdits: ["AGENTS.md"] });

  it("GivenARefusedEdit_WhenCancelled_ThenNothingStartsAndTheTicketIsHandedBack", async () => {
    const { ticket, key, fix } = await waiting(medi, refusedEdit());
    await cancel(fix);
    expect(start).not.toHaveBeenCalled();
    const back = await reload(ticket);
    expect(back.blockedBy).not.toContain(key);
    expect(back.needsYouReason).toMatchObject({ cause: "platform_restart" });
  });

  it("GivenARefusedEditAndATaskAlreadyRunning_WhenCancelled_ThenTheTicketIsNotFlagged", async () => {
    const { ticket, key, fix } = await waiting(medi, refusedEdit());
    active = [{ id: "run-2" } as Run];
    await cancel(fix);
    expect(start).not.toHaveBeenCalled();
    const back = await reload(ticket);
    expect(back.blockedBy).not.toContain(key);
    expect(back.needsAttention).toBe(false);
    const events = await tracker.listEvents(medi, ticket.id);
    expect(events.map((e) => e.body)).toContain(
      `Platform fix ${key} was cancelled: its task already runs again.`,
    );
  });

  it.each([
    "git push failed (exit 1): ! [remote rejected] HEAD -> b (refusing to allow a GitHub App to create or update workflow)",
    "git push failed (exit 1): remote: error: GH013: Repository rule violations found",
    "git push failed (exit 1): ! [remote rejected] HEAD -> b (protected branch hook declined)",
  ])("GivenAPolicyPublishRefusal_WhenCancelled_ThenNothingStarts: %s", async (why) => {
    // The reason may be cut from the 200-character evidence line: the run's error holds it.
    const error = published(why);
    const { ticket, fix } = await waiting(medi, classifyFailure({ step: "build", error }), error);
    await cancel(fix);
    expect(start).not.toHaveBeenCalled();
    expect((await reload(ticket)).needsYouReason).toMatchObject({ cause: "platform_restart" });
  });

  // AI-1496: a ticket can wait under the old cause, or on a fix Andy asked for.
  it.each(["executor_limit", "result_rejected"] as const)(
    "GivenAMissingWorkflowsPermission_WhenCancelled_ThenNothingStarts: %s",
    async (cause) => {
      const why = "the GitHub App hasn't accepted workflows write on this repo";
      const failure = { cause, evidence: why, platform: true };
      const { ticket, fix } = await waiting(medi, failure, published(why));
      await cancel(fix);
      expect(start).not.toHaveBeenCalled();
      expect((await reload(ticket)).needsYouReason).toMatchObject({ cause: "platform_restart" });
    },
  );

  it.each([
    published("The change is 23178325 bytes; the cap is 5242880"),
    "The publish job cancelled: the change was not pushed or no PR was opened (publish refused).",
    published("git push failed (exit 128): fatal: unable to access: error 502"),
  ])("GivenAFailureANewTryCanPass_WhenCancelled_ThenTheBuildStartsAgain: %s", async (error) => {
    const failure = classifyFailure({ step: "build", error });
    expect(failure.cause).toBe("executor_limit");
    const { ticket, fix } = await waiting(medi, failure, error);
    await cancel(fix);
    expect(start).toHaveBeenCalledExactlyOnceWith(medi, ticket.id, "build");
    expect((await reload(ticket)).needsAttention).toBe(false);
  });

  it("GivenATicketThatOnlyDependsOnTheFix_WhenTheFixIsCancelled_ThenItIsReleasedUnflagged", async () => {
    service.setTicketClosed((t) => fixes.closed(t));
    service.setFollowUpQueue({ scheduleCheck: async () => "scheduled" });
    const { key, fix } = await waiting(ai, refusedEdit());
    const created = await tracker.createTicket(ai, { title: "Use the API" }, "system");
    const dependent = await tracker.updateTicket(
      ai,
      created.id,
      { fields: { blockedBy: [key!] } },
      "andy",
    );
    await service.cancel(ai, fix.id, "andy");
    const released = await reload(dependent);
    expect(released.blockedBy).toEqual([]);
    expect(released.needsAttention).toBe(false);
    const events = await tracker.listEvents(ai, dependent.id);
    expect(events.map((e) => e.body)).toContain(
      `Removed ${key} from Blocked by: it was cancelled, so it can't finish.`,
    );
  });

  // In the platform's own project, `cancel` also releases blockers and wakes the build queue.
  it("GivenAWaiterInThePlatformProject_WhenTheFixIsCancelled_ThenTheQueueNeverSeesItUnflagged", async () => {
    service.setTicketClosed((t) => fixes.closed(t));
    service.setFollowUpQueue({ scheduleCheck: async () => "scheduled" });
    const { ticket, key, fix } = await waiting(ai, refusedEdit());
    waiter = ticket;
    await service.cancel(ai, fix.id, "andy");
    const back = await reload(ticket);
    expect(back.blockedBy).not.toContain(key);
    expect(back.needsYouReason).toMatchObject({ cause: "platform_restart" });
    expect(woken).not.toContain(false);
    expect(start).not.toHaveBeenCalled();
  });
});
