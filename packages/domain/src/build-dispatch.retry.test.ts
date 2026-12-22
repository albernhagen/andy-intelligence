import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
} from "@andy/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

const ticket: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
  size: "S",
  sizeReason: "one screen",
  touches: ["areas/board/**"],
};

let ms = Date.parse("2026-12-13T12:00:00.000Z");
const now = () => new Date((ms += 1000));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

// AI-931: a transient dispatch error is retried once on a later pass, then flagged with a start again.
it("GivenTheDispatchFailsTwice_WhenNext_ThenTheFirstIsRetriedAndTheSecondFlagsAStartAgain", async () => {
  const tracker = new InMemoryWorkTracker(now);
  const runStore = new InMemoryRunStore(now);
  // No repo on the host: the executor refuses every dispatch.
  const host = new InMemoryCodeHost([]);
  const projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] }))
    .id;
  await tracker.updateProject(projectId, { autoRefine: false, buildEnabled: true });
  const runs = new RunService(tracker, runStore, new WorkflowExecutor(host), now, null, null, host);
  const dispatcher = new BuildDispatcher(tracker, runStore, runs, now);
  const t = await tracker.createTicket(projectId, ticket, "andy");
  await tracker.updateTicket(
    projectId,
    t.id,
    { stage: { to: "ready", forced: false, reason: null } },
    "andy",
  );
  await tracker.updateProject(projectId, { autoBuild: true });
  const builds = async () => (await runStore.listForTicket(projectId, t.id, "build")).length;
  const flagged = async () => (await tracker.getTicket(projectId, t.id))!;

  await dispatcher.next(projectId);
  expect(await builds()).toBe(1);
  expect((await flagged()).needsAttention).toBe(false);

  await dispatcher.next(projectId);
  expect(await builds()).toBe(2);
  expect(await flagged()).toMatchObject({
    needsAttention: true,
    needsYouReason: { cause: "start_failed", start: { refusedBy: "dispatch", step: "build" } },
  });
});
