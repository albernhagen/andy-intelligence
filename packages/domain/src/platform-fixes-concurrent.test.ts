import { InMemoryWatchdogQueue, InMemoryWorkTracker, type Ticket } from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformFixes, isPlatformFix } from "./platform-fixes";
import { RepairPass } from "./repair-pass";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-31T02:00:00.000Z");
const STALL = {
  stage: "in_progress" as const,
  prNumber: null,
  idleSince: "2026-12-30T20:00:00.000Z",
  why: "its build was refused: the task workflow is disabled",
};

// AI-1512: each project's hourly repair is its own task, so two can file a fix at the same moment.
describe("two projects' repairs at the same moment", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let ai: string;
  let stalled: Ticket[];
  let start: ReturnType<typeof vi.fn>;
  let fixes: PlatformFixes;
  let repairs: RepairPass;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const now = () => NOW;
    tracker = new InMemoryWorkTracker(now);
    const project = async (key: string) => {
      const { id } = await tracker.createProject({ name: key, key, repos: [] });
      await tracker.updateProject(id, { buildEnabled: true });
      return id;
    };
    ai = await project("AI");
    stalled = [];
    for (const key of ["MEDI", "WEB"]) {
      stalled.push(await tracker.createTicket(await project(key), { title: "Stuck" }, "system"));
    }
    service = new TicketService(tracker, null, async () => {}, now);
    start = vi.fn(async () => ({}));
    fixes = new PlatformFixes(
      tracker,
      () => service,
      { start, activeForTicket: async () => [] } as never,
      { listForTicket: async () => [] },
      ai,
      now,
    );
    repairs = new RepairPass({
      tracker,
      openPrs: null,
      leases: { releaseClosedLeases: async () => [] },
      wake: async () => {},
      stalls: {
        project: async ({ id }) => {
          await fixes.stalled(
            stalled.find((t) => t.projectId === id)!,
            STALL,
          );
          return { projectId: id, stalls: 1, capped: false };
        },
      },
      queue: new InMemoryWatchdogQueue(),
      now,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("GivenTheSameRefusal_WhenBothFile_ThenOneFixStartsAndBothTicketsWaitOnIt", async () => {
    const create = vi.spyOn(service, "create");
    await Promise.all(stalled.map((t) => repairs.project(t.projectId)));
    // Both looked before either filed, so both filed.
    expect(create).toHaveBeenCalledTimes(2);

    const [kept, withdrawn] = (await tracker.listTickets(ai)).filter(isPlatformFix);
    expect(kept).toMatchObject({ key: "AI-1", stage: "ready", archived: false });
    expect(withdrawn).toMatchObject({ key: "AI-2", stage: "cancelled", archived: true });
    expect(start.mock.calls).toEqual([[ai, kept!.id, "build"]]);
    for (const t of stalled) {
      expect(await tracker.getTicket(t.projectId, t.id)).toMatchObject({
        blockedBy: ["AI-1"],
        needsAttention: false,
      });
    }
  });
});
