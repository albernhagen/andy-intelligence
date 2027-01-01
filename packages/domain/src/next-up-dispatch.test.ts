import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { MAX_ACTIVE_RUNS_GLOBAL } from "./dispatch-caps";
import { InFlightViewReader } from "./in-flight-view";
import { DispatchFactsReader } from "./next-up";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-385: the In flight view's dry run says what the dispatcher then does, and starts nothing. */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

const ready = (title: string, extra: Partial<NewTicket> = {}): NewTicket => ({
  type: "feature",
  title,
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
  size: "S",
  sizeReason: "one screen",
  touches: [`areas/${title}/**`],
  ...extra,
});

describe("In flight queue against the dispatcher", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let view: InFlightViewReader;
  let dispatcher: BuildDispatcher;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  const inReady = async (title: string, extra: Partial<NewTicket> = {}) => {
    const t = await tracker.createTicket(projectId, ready(title, extra), "andy");
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-11-27T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    const host = new InMemoryCodeHost([REPO]);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { autoBuild: true, buildEnabled: true, runsAtOnce: 2 });
    const runs = new RunService(
      tracker,
      runStore,
      new WorkflowExecutor(host),
      now,
      null,
      async () => {},
      host,
    );
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now);
    view = new InFlightViewReader(
      tracker,
      runStore,
      runs,
      { read: () => Promise.resolve({ waits: [], truncated: false }) },
      new DispatchFactsReader(runs, runStore, null, now),
      null,
      { list: (id) => tracker.listTickets(id) },
      now,
    );
  });

  it("GivenReadyTickets_WhenTheQueueIsRead_ThenTheDryRunStartsReservesAndWritesNothing", async () => {
    await inReady("One");
    await inReady("Two");
    const project = await tracker.getProject(projectId);
    const tickets = await tracker.listTickets(projectId);

    const { queue } = await view.read(projectId);

    expect(queue.map((i) => i.status)).toEqual(["starts_now", "starts_now"]);
    expect(await runStore.listActive(projectId)).toEqual([]);
    expect(await tracker.getProject(projectId)).toEqual(project);
    expect(await tracker.listTickets(projectId)).toEqual(tickets);
  });

  it("GivenTheSameTickets_WhenTheDispatcherRunsAfterTheDryRun_ThenItStartsWhatTheDryRunSaid", async () => {
    await tracker.updateProject(projectId, { runsAtOnce: 1 });
    const blocker = await tracker.createTicket(projectId, ready("Blocker"), "andy");
    await inReady("Blocked", { blockedBy: [blocker.key] });
    const free = await inReady("Free");
    await inReady("Later");

    const { queue } = await view.read(projectId);
    const run = await dispatcher.next(projectId);

    expect(queue.map((i) => i.status)).toEqual(["skipped", "starts_now", "next"]);
    expect(queue[1]?.ticketKey).toBe(free.key);
    expect(run?.ticketId).toBe(free.id);
  });

  it("GivenOtherProjectsFillTheGlobalCap_WhenRead_ThenTheQueueSaysTheGlobalCap", async () => {
    await inReady("One");
    const other = await tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
    for (let i = 0; i < MAX_ACTIVE_RUNS_GLOBAL; i += 1) {
      await runStore.create({
        projectId: other.id,
        ticketId: `o${i}`,
        step: "refine",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
    }

    const { queue, idle } = await view.read(projectId);

    expect(queue.map((i) => i.status)).toEqual(["next"]);
    expect(idle).toBe(
      "Auto-build is at the global cap (8 agent tasks at once across projects, 4 until a run reports quota)",
    );
  });
});
