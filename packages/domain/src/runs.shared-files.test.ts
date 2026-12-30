import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-30T12:00:00.000Z");
const ROUTE = { harness: "claude-code", provider: "claude-sub", model: "sonnet" } as const;

describe("RunService shared files in refine prompts (AI-1401)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  /** `n` build tasks that ended yesterday, each naming the app file. */
  const finishedBuilds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const run = await runs.create({
        projectId,
        ticketId: null,
        step: "build",
        route: ROUTE,
        tier: null,
        touches: ["apps/api/src/app.ts", "docs/features/board.md"],
      });
      await runs.update(
        run.id,
        { status: "succeeded", endedAt: new Date(NOW.getTime() - 86_400_000).toISOString() },
        ["queued"],
      );
    }
  };
  const refineTicket = async (): Promise<Ticket> => {
    const t = await tracker.createTicket(
      projectId,
      { type: "feature", title: "Board", body: "Andy can't see his tickets." },
      "andy",
    );
    return tracker.updateTicket(projectId, t.id, { fields: { upNextRank: "0000000001" } }, "andy");
  };
  const refinePrompt = async () => {
    const run = await service.start(projectId, (await refineTicket()).id, "refine");
    return run.prompt ?? "";
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { runsAtOnce: 3 });
  });

  it("GivenSixFinishedBuildsNamingAFile_WhenRefineStarts_ThenItsPromptListsTheFileWithItsCount", async () => {
    await finishedBuilds(6);
    const prompt = await refinePrompt();
    expect(prompt).toContain("<shared-files>");
    expect(prompt).toContain('{"path":"apps/api/src/app.ts","builds":6}');
    expect(prompt).not.toContain("docs/features/board.md");
    // After the ticket block, so the fixed prefix still caches.
    expect(prompt.indexOf("<shared-files>")).toBeGreaterThan(prompt.indexOf("</ticket>"));
  });

  it("GivenFourFinishedBuilds_WhenRefineStarts_ThenNoList", async () => {
    await finishedBuilds(4);
    expect(await refinePrompt()).not.toContain("<shared-files>");
  });

  it("GivenTheBuildTasksCantBeRead_WhenRefineStarts_ThenItStartsWithNoList", async () => {
    await finishedBuilds(6);
    vi.spyOn(runs, "listEndedBetween").mockRejectedValue(new Error("store down"));
    const run = await service.start(projectId, (await refineTicket()).id, "refine");
    expect(run.step).toBe("refine");
    expect(run.prompt).not.toContain("<shared-files>");
  });
});
