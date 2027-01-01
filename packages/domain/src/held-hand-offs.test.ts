import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { branchFor } from "./builds";
import { isHandCheck } from "./hand-checks";
import { releaseHeldHandOffs } from "./held-hand-offs";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const NOW = new Date("2026-12-28T12:00:00.000Z");

const secretStep = (waitsOn: string[]) => ({
  step: "Put the Claude API key in Secret Manager and Cloud Run",
  onlyAndy: true,
  why: "Only Andy holds the key",
  waitsOn,
});

describe("AI-1286: a hand-off step held until what it waits for is Done", () => {
  let tracker: InMemoryWorkTracker;
  let service: RunService;
  let projectId: string;
  let sourceEpic: Ticket;
  let deployEpic: Ticket;
  let deploy: Ticket;

  const ready = async (t: Ticket) =>
    tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  const done = async (t: Ticket) => {
    const moved = await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    await releaseHeldHandOffs(tracker, moved, NOW);
    return moved;
  };
  const started = async () => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Claude summaries",
        parentId: sourceEpic.id,
        body: "Summaries need Claude.",
        acceptanceCriteria: ["WHEN Andy opens a visit THE SYSTEM SHALL show its summary"],
        size: "S",
        sizeReason: "one call",
      },
      "andy",
    );
    const ticket = await ready(t);
    const run = await service.start(projectId, ticket.id, "build");
    await service.context(run.id, run.executor!);
    return { ticket, run };
  };
  const report = (run: Run, ticket: Ticket, result: Partial<RunResult>) =>
    service.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1000,
      tokensOut: 200,
      costUsd: 0.42,
      branch: branchFor(ticket.key, run.id),
      pullRequest: `${REPO.url}/pull/9`,
      ...result,
    });
  const handOff = async (source: Ticket) =>
    (await tracker.listTickets(projectId)).find(
      (t) => t.id !== source.id && t.type === "chore" && t.title.startsWith("Put the Claude"),
    )!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    service = new RunService(
      tracker,
      new InMemoryRunStore(() => NOW),
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true });
    sourceEpic = await tracker.createTicket(projectId, { type: "epic", title: "M6" }, "andy");
    deployEpic = await tracker.createTicket(projectId, { type: "epic", title: "M8" }, "andy");
    deploy = await tracker.createTicket(
      projectId,
      { type: "chore", title: "First deploy", parentId: deployEpic.id },
      "andy",
    );
  });

  it("GivenAnAndyStepWaitingOnOpenWork_WhenTheBuildReports_ThenItIsFiledBlockedAndOutOfNeedsYou", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, { output: { ...buildOutput, handOffs: [secretStep([deploy.key])] } });
    const made = await handOff(ticket);
    expect(made).toMatchObject({
      blockedBy: [deploy.key],
      needsAttention: false,
      needsYouReason: null,
      overrides: { assignee: "me" },
    });
    const comment = (await tracker.listEvents(projectId, ticket.id)).at(-1)!.body!;
    expect(comment).toContain(
      `${made.key}: ${made.title} (yours, held until ${deploy.key} is Done)`,
    );
  });

  it("GivenAStepWaitingOnAnotherEpicsWork_WhenFiled_ThenItSitsUnderThatEpicNotTheSourceEpic", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, { output: { ...buildOutput, handOffs: [secretStep([deploy.key])] } });
    expect((await handOff(ticket)).parentId).toBe(deployEpic.id);
  });

  it("GivenAStepWaitingOnAnEpic_WhenFiled_ThenItHasNoEpicSoNeitherWaitsOnTheOther", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, {
      output: { ...buildOutput, handOffs: [secretStep([deployEpic.key])] },
    });
    expect(await handOff(ticket)).toMatchObject({ parentId: null, blockedBy: [deployEpic.key] });
  });

  it("GivenEveryBlockerIsDone_WhenTheLastOneCloses_ThenTheStepIsFlaggedForAndy", async () => {
    const other = await tracker.createTicket(projectId, { title: "Domain name" }, "andy");
    const { ticket, run } = await started();
    await report(run, ticket, {
      output: { ...buildOutput, handOffs: [secretStep([deploy.key, other.key])] },
    });
    await done(deploy);
    expect((await handOff(ticket)).needsAttention).toBe(false);
    await done(other);
    const made = await handOff(ticket);
    expect(made).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "todo" },
    });
    expect(made.needsYouReason).toMatchObject({
      note: expect.stringContaining("Put the Claude API key in Secret Manager and Cloud Run"),
    });
  });

  // AI-1511: a check waiting for a deploy is a hand check once the deploy is Done, not before.
  it("GivenAHeldHandCheck_WhenItsBlockerIsDone_ThenItIsAHandCheckToTry", async () => {
    const { ticket, run } = await started();
    const check = { ...secretStep([deploy.key]), check: true as const };
    await report(run, ticket, { output: { ...buildOutput, handOffs: [check] } });
    expect(isHandCheck(await handOff(ticket))).toBe(false);
    await done(deploy);
    expect(isHandCheck(await handOff(ticket))).toBe(true);
  });

  it("GivenOneStepsWriteFails_WhenItsBlockerCloses_ThenTheOthersAreFlaggedAndTheReleaseThrowsForARetry", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, { output: { ...buildOutput, handOffs: [secretStep([deploy.key])] } });
    const step = await handOff(ticket);
    const moved = await tracker.updateTicket(
      projectId,
      deploy.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    const update = vi
      .spyOn(tracker, "updateTicket")
      .mockRejectedValueOnce(new Error("write failed"));
    await expect(releaseHeldHandOffs(tracker, moved, NOW)).rejects.toThrow(step.key);
    update.mockRestore();
    expect((await handOff(ticket)).needsAttention).toBe(false);
    // The queue's retry flags it, and a second retry finds nothing left to flag.
    expect(await releaseHeldHandOffs(tracker, moved, NOW)).toBe(1);
    expect((await handOff(ticket)).needsYouReason).toMatchObject({ cause: "todo" });
    expect(await releaseHeldHandOffs(tracker, moved, NOW)).toBe(0);
  });

  it("GivenABlockedTicketThatIsNoHandOff_WhenItsBlockerIsDone_ThenItIsNotFlagged", async () => {
    const plain = await tracker.createTicket(
      projectId,
      { title: "Something else", blockedBy: [deploy.key] },
      "andy",
    );
    await done(deploy);
    expect((await tracker.getTicket(projectId, plain.id))!.needsAttention).toBe(false);
  });

  it("GivenTheBlockerClosesWhileTheStepIsFiled_WhenFiled_ThenItIsFlaggedAtOnce", async () => {
    const { ticket, run } = await started();
    const create = tracker.createTicket.bind(tracker);
    vi.spyOn(tracker, "createTicket").mockImplementation(async (...args) => {
      const made = await create(...args);
      // Its closed hook already ran, before this step existed.
      if (made.blockedBy.includes(deploy.key)) {
        await tracker.updateTicket(
          projectId,
          deploy.id,
          { stage: { to: "done", forced: true, reason: null } },
          "andy",
        );
      }
      return made;
    });
    await report(run, ticket, { output: { ...buildOutput, handOffs: [secretStep([deploy.key])] } });
    vi.mocked(tracker.createTicket).mockRestore();
    expect((await handOff(ticket)).needsYouReason).toMatchObject({ cause: "todo" });
    const comment = (await tracker.listEvents(projectId, ticket.id)).at(-1)!.body!;
    expect(comment).toContain("(yours, in Needs you)");
  });

  it.each([
    ["is already Done", async () => (await done(deploy)).key],
    ["doesn't exist", async () => "MEDI-999"],
    ["is in another project", async () => "AI-1"],
  ])(
    "GivenAStepWaitingOnATicketThat%s_WhenFiled_ThenItIsFlaggedAtOnceUnderTheSourceEpic",
    async (_, key) => {
      const waitsOn = await key();
      const { ticket, run } = await started();
      await report(run, ticket, { output: { ...buildOutput, handOffs: [secretStep([waitsOn])] } });
      expect(await handOff(ticket)).toMatchObject({
        blockedBy: [],
        parentId: sourceEpic.id,
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "todo" },
      });
    },
  );
});
