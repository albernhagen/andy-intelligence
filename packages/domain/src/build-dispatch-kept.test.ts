import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

/**
 * AI-1253: owner-merge files build like any others (a build publishes them, ADR-0413); a ticket
 * touching a path the executor profile denies is skipped, never flagged or given to Andy.
 */
describe("BuildDispatcher kept and denied paths (AI-1253)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let dispatcher: BuildDispatcher;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  const inReady = async (title: string, extra: Partial<NewTicket> = {}) => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        touches: [`areas/${title}/**`],
        ...extra,
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };
  const builds = async (ticketId: string) =>
    (await runStore.listForTicket(projectId, ticketId)).filter((r) => r.step === "build");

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
    });
    const runs = new RunService(tracker, runStore, new WorkflowExecutor(host), now);
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now, null);
  });

  it("GivenATicketTouchingAnOwnerMergeFile_WhenDispatched_ThenItBuildsAndIsNotGivenToAndy", async () => {
    const kept = await inReady("Kept", {
      touches: ["platform/procedures/build.md", "packages/domain/src/merge-queue.ts"],
    });
    expect((await dispatcher.next(projectId))?.ticketId).toBe(kept.id);
    const after = (await tracker.getTicket(projectId, kept.id))!;
    expect(after.needsAttention).toBe(false);
    expect(after.overrides.assignee).toBeUndefined();
  });

  it("GivenATicketTouchingADeniedPath_WhenDispatched_ThenItIsSkippedUnflaggedAndStaysTheAgents", async () => {
    const denied = await inReady("Denied", {
      touches: [".github/dependabot.yml", "areas/Denied/**"],
    });
    const plain = await inReady("Plain");
    const comment = vi.spyOn(tracker, "addComment");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(plain.id);
    expect(await builds(denied.id)).toEqual([]);
    const after = (await tracker.getTicket(projectId, denied.id))!;
    expect(after.needsAttention).toBe(false);
    expect(after.needsYouReason ?? null).toBeNull();
    expect(after.overrides.assignee).toBeUndefined();
    expect(comment).not.toHaveBeenCalledWith(projectId, denied.id, expect.anything(), "system");
  });

  it("GivenAndyPickedTheAgent_WhenATicketTouchesADeniedPath_ThenItBuilds", async () => {
    const denied = await inReady("Denied", {
      touches: ["platform/executor/profile.json"],
      overrides: { assignee: "agent" },
    });
    expect((await dispatcher.next(projectId))?.ticketId).toBe(denied.id);
  });
});
