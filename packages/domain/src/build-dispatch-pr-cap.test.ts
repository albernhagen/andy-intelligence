import { InMemoryCodeHost, InMemoryRunStore, InMemoryWorkTracker, type Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { MAX_PRS_WAITING_PER_PROJECT } from "./dispatch-caps";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

type Gate = Pick<Run, "mergeVerdict" | "verdictReasons" | "gateReasons">;

/** What the merge gate recorded on the build that opened each PR. */
const GATE: Record<"your_merge" | "checks_failed" | "checks_running" | "not_judged", Gate> = {
  your_merge: { mergeVerdict: "wait", verdictReasons: ["mode_manual"], gateReasons: [] },
  checks_failed: {
    mergeVerdict: "wait",
    verdictReasons: ["gate_not_clean"],
    gateReasons: ["checks_failed"],
  },
  checks_running: { mergeVerdict: null, verdictReasons: [], gateReasons: ["checks_pending"] },
  not_judged: { mergeVerdict: null, verdictReasons: [], gateReasons: [] },
};

/**
 * ADR-0461: the open-PR cap counts only agent PRs that wait on Andy or that the gate hasn't judged
 * yet, plus tasks in flight.
 */
describe("BuildDispatcher open-PR cap (AI-1130)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let dispatcher: BuildDispatcher;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  const ticket = async (title: string, to: "ready" | "ready_for_review") => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        touches: [`areas/${title.replaceAll(" ", "-")}/**`],
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to, forced: to !== "ready", reason: null } },
      "andy",
    );
  };

  /** A ticket in Ready for review whose agent PR waits on `waits`. */
  const inReview = async (title: string, waits: keyof typeof GATE) => {
    const t = await ticket(title, "ready_for_review");
    const run = await runStore.create({
      projectId,
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    await runStore.update(
      run.id,
      {
        status: "succeeded",
        endedAt: new Date(ms).toISOString(),
        links: { pullRequest: `${REPO.url}/pull/${title.length}` },
        ...GATE[waits],
      },
      ["queued"],
    );
  };

  const builds = async (ticketId: string) =>
    (await runStore.listForTicket(projectId, ticketId)).filter((r) => r.step === "build");
  const decision = async () => (await tracker.getProject(projectId))?.lastDispatch?.decision;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-12-22T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    const host = new InMemoryCodeHost([REPO]);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
      runsAtOnce: 5,
    });
    const runs = new RunService(tracker, runStore, new WorkflowExecutor(host), now);
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now, null);
  });

  it("GivenACapOfAgentPrsOnlySomeWaitingOnAndy_WhenNext_ThenABuildStarts", async () => {
    const holds = ["checks_failed", "checks_running"] as const;
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT; i++) {
      await inReview(`Built ${i}`, i < 6 ? "your_merge" : holds[i % 2]!);
    }
    const waiting = await ticket("Waiting", "ready");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(waiting.id);
    expect(await builds(waiting.id)).toHaveLength(1);
  });

  it("GivenFortyNinePrsWaitingOnAndy_WhenNext_ThenABuildStartsFromBuildReadsOnly", async () => {
    // AI-1491: MEDI stopped at 10 waiting PRs; the 50th slot still starts a build.
    for (let i = 0; i < 49; i++) await inReview(`Mine ${i}`, "your_merge");
    const inReviewIds = (await tracker.listTickets(projectId))
      .filter((t) => t.stage === "ready_for_review")
      .map((t) => t.id);
    const waiting = await ticket("Waiting", "ready");
    const reads = vi.spyOn(runStore, "listForTicket");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(waiting.id);
    const steps = reads.mock.calls.filter(([, id]) => inReviewIds.includes(id)).map((c) => c[2]);
    expect(steps.length).toBeGreaterThanOrEqual(49);
    expect(new Set(steps)).toEqual(new Set(["build"]));
  });

  it("GivenAndysPrsAndTasksInFlightReachTheCap_WhenNext_ThenNothingMoreStartsAtThePrCap", async () => {
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT - 2; i++) {
      await inReview(`Mine ${i}`, "your_merge");
    }
    for (let i = 0; i < 3; i++) await inReview(`Red ${i}`, "checks_failed");
    const [a, b, c] = [
      await ticket("A", "ready"),
      await ticket("B", "ready"),
      await ticket("C", "ready"),
    ];
    await dispatcher.next(projectId);
    expect(await builds(a.id)).toHaveLength(1);
    expect(await builds(b.id)).toHaveLength(1);
    expect(await builds(c.id)).toEqual([]);
    expect(await decision()).toBe("prs_waiting_cap");
  });

  it("GivenBuildsFinishedBeforeTheGateJudgedTheirPrs_WhenNext_ThenTheyCountAndNothingStarts", async () => {
    for (let i = 0; i < MAX_PRS_WAITING_PER_PROJECT; i++) {
      await inReview(`Fresh ${i}`, i < 3 ? "your_merge" : "not_judged");
    }
    const waiting = await ticket("Waiting", "ready");
    await dispatcher.next(projectId);
    expect(await builds(waiting.id)).toEqual([]);
    expect(await decision()).toBe("prs_waiting_cap");
  });
});
