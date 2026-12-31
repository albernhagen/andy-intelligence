import { InMemoryRunStore, InMemoryWorkTracker, type Executor } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { RunService } from "./runs";

/** AI-931: a failed build start is retried once before the ticket is flagged. */
describe("BuildDispatcher dispatch retry (AI-931)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  /** An executor that refuses every start, as GitHub does on a 5xx. */
  const refusing: Executor = {
    start: async () => {
      throw new Error("GitHub answered 502");
    },
    status: async () => {
      throw new Error("never started");
    },
    agentJob: async () => {
      throw new Error("never started");
    },
    cancel: async () => {},
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-11-05T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: ["a/b"] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
    });
  });

  it("GivenTheExecutorRefusesTheStart_WhenNextRunsTwice_ThenTheFirstFailureRetriesAndTheSecondFlags", async () => {
    const runs = new RunService(tracker, runStore, refusing, now);
    const dispatcher = new BuildDispatcher(tracker, runStore, runs, now, null);
    const created = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Board",
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        touches: ["areas/Board/**"],
      },
      "andy",
    );
    const t = await tracker.updateTicket(
      projectId,
      created.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const builds = async () =>
      (await runStore.listForTicket(projectId, t.id)).filter((r) => r.step === "build");

    // The first dispatch error may be transient: not flagged, the next pass retries.
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds()).toHaveLength(1);
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({ needsAttention: false });

    // The second failed start in a row flags it with a start again.
    expect(await dispatcher.next(projectId)).toBeNull();
    expect(await builds()).toHaveLength(2);
    expect(await tracker.getTicket(projectId, t.id)).toMatchObject({
      needsAttention: true,
      needsYouReason: { cause: "start_failed", start: { refusedBy: "dispatch", step: "build" } },
    });
    const last = (await tracker.listEvents(projectId, t.id)).findLast((e) => e.kind === "comment");
    expect(last?.body).toMatch(/^Build couldn't start/);
  });
});
