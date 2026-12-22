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

/** AI-1035: a Ready ticket that touches a kept path never builds on its own and is flagged. */
describe("BuildDispatcher kept paths (AI-1035)", () => {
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

  it("GivenATicketTouchingAKeptPath_WhenDispatched_ThenNoBuildStartsAndItIsFlaggedNamingThePath", async () => {
    const kept = await inReady("Kept", {
      touches: ["platform/procedures/build.md", "areas/Kept/**"],
    });
    const plain = await inReady("Plain");
    expect((await dispatcher.next(projectId))?.ticketId).toBe(plain.id);
    expect(await builds(kept.id)).toEqual([]);
    const flagged = (await tracker.getTicket(projectId, kept.id))!;
    expect(flagged.needsAttention).toBe(true);
    expect(flagged.needsYouReason).toMatchObject({ kind: "system", cause: "todo" });
    const note = JSON.stringify(flagged.needsYouReason);
    expect(note).toContain("platform/procedures/build.md");
    expect(note).not.toContain("areas/Kept");
    expect(note).toContain("session");
  });

  it("GivenAKeptPathFlagClearedByAndy_WhenDispatchedAgain_ThenItIsNotFlaggedAgain", async () => {
    const kept = await inReady("Kept", { touches: ["platform/procedures/build.md"] });
    await dispatcher.next(projectId);
    const flagged = (await tracker.getTicket(projectId, kept.id))!;
    expect(flagged.overrides.assignee).toBe("me");
    await tracker.updateTicket(
      projectId,
      kept.id,
      { fields: { needsAttention: false, needsYouReason: null } },
      "andy",
    );
    const comment = vi.spyOn(tracker, "addComment");
    expect(await dispatcher.next(projectId)).toBeNull();
    const after = (await tracker.getTicket(projectId, kept.id))!;
    expect(after.needsAttention).toBe(false);
    expect(comment).not.toHaveBeenCalled();
    expect(await builds(kept.id)).toEqual([]);
  });

  it("GivenTheFlagWriteFails_WhenDispatchedAgain_ThenTheTicketIsFlaggedOnTheLaterPass", async () => {
    const kept = await inReady("Kept", { touches: ["platform/procedures/build.md"] });
    vi.spyOn(tracker, "addComment").mockRejectedValueOnce(new Error("tracker down"));
    expect(await dispatcher.next(projectId)).toBeNull();
    const first = (await tracker.getTicket(projectId, kept.id))!;
    expect(first.overrides.assignee).not.toBe("me");
    expect(await dispatcher.next(projectId)).toBeNull();
    const later = (await tracker.getTicket(projectId, kept.id))!;
    expect(later.needsAttention).toBe(true);
    expect(later.overrides.assignee).toBe("me");
    expect(await builds(kept.id)).toEqual([]);
  });

  it("GivenAndyPickedTheAgent_WhenATicketTouchesAKeptPath_ThenItBuilds", async () => {
    const kept = await inReady("Kept", {
      touches: ["platform/procedures/build.md"],
      overrides: { assignee: "agent" },
    });
    expect((await dispatcher.next(projectId))?.ticketId).toBe(kept.id);
  });
});
