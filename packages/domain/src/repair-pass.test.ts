import { InMemoryWatchdogQueue, InMemoryWorkTracker, type Project } from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenPrProjectResult } from "./open-pr-pass";
import {
  REPAIR_SPACING_MS,
  REPAIR_TASK_BUDGET_MS,
  RepairPass,
  type RepairPassDeps,
} from "./repair-pass";

/** AI-1512: the hourly pass queues one repair task per project, each with its own time. */

describe("repair pass", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  let calls: string[];
  let deps: RepairPassDeps;
  let repairs: RepairPass;

  beforeEach(async () => {
    clock = Date.parse("2026-12-31T02:00:03.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    queue = new InMemoryWatchdogQueue();
    calls = [];
    deps = {
      tracker,
      openPrs: {
        hourlyPass: vi.fn(async (projectId: string) => {
          calls.push(`open PRs ${projectId}`);
          return { projectId } as OpenPrProjectResult;
        }),
      },
      stalls: {
        project: vi.fn(async ({ id }: Project, _mayRepair?: () => boolean) => {
          calls.push(`stalls ${id}`);
          return { projectId: id, stalls: 0, capped: false };
        }),
      },
      leases: {
        releaseClosedLeases: vi.fn(async (projectId: string) => {
          calls.push(`leases ${projectId}`);
          return projectId === "ai" ? ["AI-1"] : [];
        }),
      },
      wake: vi.fn(async (projectId: string) => {
        calls.push(`wake ${projectId}`);
      }),
      queue,
      now,
    };
    repairs = new RepairPass(deps);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await project("AI", { buildEnabled: true });
    await project("WEB", { buildEnabled: true });
  });

  afterEach(() => vi.restoreAllMocks());

  async function project(key: string, patch: { buildEnabled?: boolean; paused?: boolean }) {
    const p = await tracker.createProject({ name: key, key, repos: [] });
    return tracker.updateProject(p.id, patch);
  }

  const queued = () => [...queue.queued.values()];

  it("GivenSeveralProjects_WhenThePassFires_ThenOneRepairIsQueuedPerEnabledUnpausedProject", async () => {
    await project("PAUSED", { buildEnabled: true, paused: true });
    await project("OFF", { buildEnabled: false });

    expect(await repairs.pass()).toEqual(["ai", "web"]);

    expect(queued()).toEqual([
      { kind: "repair_project", projectId: "ai", at: "2026-12-31T02:00:03.000Z" },
      { kind: "repair_project", projectId: "web", at: "2026-12-31T02:00:15.000Z" },
    ]);
    expect(deps.openPrs!.hourlyPass).not.toHaveBeenCalled();
    // On hold on purpose: the pass closes their stalls and releases closed tickets' leases itself.
    expect(calls).toEqual(["leases paused", "stalls paused", "leases off", "stalls off"]);
  });

  it("GivenThePassIsDeliveredTwice_WhenItFires_ThenEachProjectIsStillQueuedOnce_AndAgainNextHour", async () => {
    await repairs.pass();
    clock += 5 * 60_000;
    await repairs.pass();
    expect(queued()).toHaveLength(2);
    // A moment early is still the next hour's pass.
    clock = Date.parse("2026-12-31T02:59:59.000Z");
    await repairs.pass();
    expect(queued()).toHaveLength(4);
  });

  const times = () =>
    queued().flatMap((c) => (c.kind === "repair_project" ? [Date.parse(c.at)] : []));

  it("Given35Projects_WhenThePassFires_ThenNoMinuteHoldsMoreThan5Repairs", async () => {
    for (let i = 0; i < 33; i++) await project(`P${i}`, { buildEnabled: true });
    expect(await repairs.pass()).toHaveLength(35);
    const at = times();
    expect(at).toHaveLength(35);
    // A fixed window of the routes' limit (30 a minute) can start at any repair.
    for (const from of at) {
      expect(at.filter((t) => t >= from && t < from + 60_000).length).toBeLessThanOrEqual(5);
    }
  });

  it("GivenAPassDeliveredLate_WhenItFires_ThenTheRepairsShareTheRestOfItsHour", async () => {
    clock = Date.parse("2026-12-31T02:59:50.000Z") - 60_000;
    for (let i = 0; i < 8; i++) await project(`P${i}`, { buildEnabled: true });
    await repairs.pass();
    const at = times();
    expect(at[1]! - at[0]!).toBe(7_000);
    expect(at[1]! - at[0]!).toBeLessThan(REPAIR_SPACING_MS);
    expect(at.at(-1)!).toBeLessThan(Date.parse("2026-12-31T03:00:00.000Z"));
    // Its hour's repairs are queued, so a second delivery adds none.
    clock += 1_000;
    await repairs.pass();
    expect(times()).toHaveLength(10);
  });

  it("GivenOneProjectCantBeQueued_WhenThePassFires_ThenTheOthersAreAndItIsLogged", async () => {
    const real = queue.scheduleCheck.bind(queue);
    vi.spyOn(queue, "scheduleCheck").mockImplementation(async (c) => {
      if (c.kind === "repair_project" && c.projectId === "ai") throw new Error("queue down");
      return real(c);
    });
    expect(await repairs.pass()).toEqual(["web"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("project repair not queued"));
  });

  it("GivenTheProjectListFails_WhenThePassFires_ThenItIsLoggedNotThrown", async () => {
    vi.spyOn(tracker, "listProjects").mockRejectedValueOnce(new Error("store down"));
    expect(await repairs.pass()).toEqual([]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("couldn't list projects"));
  });

  it("GivenAnyTime_WhenTheNextPassIsQueued_ThenItIsTheNextWholeHour", async () => {
    expect(await repairs.scheduleNext()).toBe("2026-12-31T03:00:00.000Z");
    // Delivered a moment early, it doesn't queue its own hour again.
    clock = Date.parse("2026-12-31T02:59:59.000Z");
    expect(await repairs.scheduleNext()).toBe("2026-12-31T04:00:00.000Z");
    expect(queued().map((c) => c.kind)).toEqual(["repair_pass", "repair_pass"]);
    vi.spyOn(queue, "scheduleCheck").mockRejectedValueOnce(new Error("queue down"));
    expect(await repairs.scheduleNext()).toBeNull();
  });

  it("GivenAProjectsRepair_WhenDelivered_ThenItsOpenPrPassRunsThenItsStallCheckAndNoOtherProject", async () => {
    expect(await repairs.project("ai")).toEqual({
      projectId: "ai",
      openPrs: { projectId: "ai" },
      stalls: { projectId: "ai", stalls: 0, capped: false },
    });
    expect(calls).toEqual(["open PRs ai", "leases ai", "wake ai", "stalls ai"]);
  });

  it("GivenNoLeaseToRelease_WhenARepairIsDelivered_ThenTheBuildQueueIsNotWoken (AI-1568)", async () => {
    await repairs.project("web");
    expect(deps.leases.releaseClosedLeases).toHaveBeenCalledWith("web");
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it("GivenAFailedWake_WhenARepairReleasesALease_ThenItIsLoggedAndTheStallCheckStillRuns (AI-1568)", async () => {
    vi.mocked(deps.wake).mockRejectedValueOnce(new Error("queue down"));
    expect(await repairs.project("ai")).toMatchObject({ stalls: { stalls: 0 } });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("build queue not woken"));
  });

  it("GivenASlowProject_WhenAnothersRepairRunsBesideIt_ThenEachCountsItsOwnTime", async () => {
    const left: Record<string, boolean> = {};
    let release = () => {};
    deps.openPrs!.hourlyPass = vi.fn(async (projectId: string) => {
      // The slow one is still running when the other starts, past the slow one's time.
      if (projectId === "ai") await new Promise<void>((resolve) => (release = resolve));
      return null;
    });
    deps.stalls!.project = vi.fn(async ({ id }: Project, mayRepair?: () => boolean) => {
      left[id] = mayRepair!();
      return { projectId: id, stalls: 0, capped: false };
    });
    const slow = repairs.project("ai");
    clock += REPAIR_TASK_BUDGET_MS;
    await repairs.project("web");
    release();
    await slow;
    // Its stalls are still checked; only the repairs of them wait for the next hour.
    expect(left).toEqual({ ai: false, web: true });
  });

  it("GivenAGoneProjectOrAFailingRead_WhenItsRepairIsDelivered_ThenNothingThrows", async () => {
    expect(await repairs.project("gone")).toBeNull();
    vi.spyOn(tracker, "getProject").mockRejectedValueOnce(new Error("store down"));
    expect(await repairs.project("ai")).toMatchObject({ projectId: "ai", stalls: null });
    expect(calls).not.toContain("stalls ai");
  });

  it("GivenNoGitHub_WhenARepairIsDelivered_ThenTheStallCheckStillRuns", async () => {
    repairs = new RepairPass({ ...deps, openPrs: null });
    expect(await repairs.project("ai")).toMatchObject({ openPrs: null, stalls: { stalls: 0 } });
  });
});
