import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  WorkTrackerError,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { branchFor } from "./builds";
import { recommendedOption } from "./needs-you-batch-questions";
import { RunService, type RunResult } from "./runs";
import { NO_RECOMMENDATION } from "./runs/hand-offs";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-24T12:00:00.000Z");

const decision = {
  question: "Should the step list be sorted alphabetically?",
  context: "The build page lists steps in the order callers rely on.",
  options: [
    { label: "Sort them", consequence: "Callers need updating.", effect: "build" },
    { label: "Keep the order", consequence: "Nothing changes.", effect: "close" },
  ],
  recommendation: { answer: "Keep the order", reason: "Callers rely on it." },
};
const decisionStep = (d: unknown = decision) => ({
  step: "Decide whether the step list is sorted alphabetically",
  onlyAndy: true,
  why: "The ticket body and its out-of-scope list disagree",
  decision: d,
});

describe("AI-1221: a build's leftover decision asks a real question", () => {
  let tracker: InMemoryWorkTracker;
  let service: RunService;
  let tickets: TicketService;
  let projectId: string;
  let dispatch: ReturnType<typeof vi.fn<(projectId: string) => Promise<unknown>>>;

  const build = async (handOffs: unknown[]) => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Steps",
        body: "List the steps.",
        acceptanceCriteria: ["WHEN Andy opens the page THE SYSTEM SHALL list the steps"],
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
    const run: Run = await service.start(projectId, ticket.id, "build");
    await service.context(run.id, run.executor!);
    const result: RunResult = {
      status: "succeeded",
      summary: "done",
      output: { ...buildOutput, handOffs },
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch: branchFor(ticket.key, run.id),
      pullRequest: `${REPO.url}/pull/9`,
    };
    await service.report(run.id, run.executor!, result);
    const made = (await tracker.listTickets(projectId)).filter((x) => x.id !== ticket.id);
    return { source: ticket, made: made[0]! };
  };
  const questionsOn = (t: Ticket) => tracker.listQuestions({ projectId, ticketId: t.id });
  const reread = async (t: Ticket) => (await tracker.getTicket(projectId, t.id))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    service = new RunService(
      tracker,
      new InMemoryRunStore(() => NOW),
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    dispatch = vi.fn(async (_projectId: string): Promise<unknown> => undefined);
    tickets = new TicketService(tracker, null, dispatch, () => NOW);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
  });

  it("GivenADecisionHandOff_WhenTheBuildReports_ThenItsTicketAsksTheQuestionWithEffectsAndARecommendation", async () => {
    const { source, made } = await build([decisionStep()]);
    expect(made).toMatchObject({
      stage: "backlog",
      upNextRank: null,
      overrides: { assignee: "me" },
      needsAttention: true,
      needsYouReason: { cause: "questions" },
    });
    const [q] = await questionsOn(made);
    expect(q).toMatchObject({
      text: decision.question,
      options: ["Sort them", "Keep the order"],
      recommendation: decision.recommendation,
      cost: null,
      status: "open",
    });
    expect(q!.choices.map((c) => c.effect)).toEqual(["build", "close"]);
    expect(q!.choices[0]!.consequence).toContain("Up next");
    expect(recommendedOption(q!)).toBe("Keep the order");
    const comment = (await tracker.listEvents(projectId, source.id)).at(-1)!.body!;
    expect(comment).toContain(`${made.key}: ${made.title} (a question for you)`);
  });

  it("GivenAnAnswerWhoseEffectIsBuild_WhenAndyPicksIt_ThenTheAnswerIsRecordedAndTheTicketGoesToUpNext", async () => {
    const { made } = await build([decisionStep()]);
    const [q] = await questionsOn(made);
    dispatch.mockClear();
    await tickets.answer(q!.id, "Sort them", "ui", "andy");
    const now = await reread(made);
    expect(now.stage).toBe("backlog");
    expect(now.upNextRank).not.toBeNull();
    expect(now.needsAttention).toBe(false);
    expect((await questionsOn(made))[0]).toMatchObject({ status: "answered", answer: "Sort them" });
    expect(dispatch).toHaveBeenCalledWith(projectId);
  });

  it("GivenAnAnswerWhoseEffectIsClose_WhenAndyPicksIt_ThenTheAnswerIsRecordedAndTheTicketIsDone", async () => {
    const { made } = await build([decisionStep()]);
    const [q] = await questionsOn(made);
    await tickets.answer(q!.id, "Keep the order", "mcp", "andy");
    const now = await reread(made);
    expect(now.stage).toBe("done");
    expect(now.needsAttention).toBe(false);
    const moved = (await tracker.listEvents(projectId, made.id)).find(
      (e) => e.kind === "stage_changed",
    );
    expect(moved?.body).toContain("Decided: Keep the order");
  });

  it("GivenAnAnswerThatIsNoOption_WhenAndyTypesIt_ThenNothingMovesAndItStaysHisStep", async () => {
    const { made } = await build([decisionStep()]);
    const [q] = await questionsOn(made);
    await tickets.answer(q!.id, "Ask the team first", "ui", "andy");
    const now = await reread(made);
    expect(now).toMatchObject({
      stage: "backlog",
      upNextRank: null,
      needsAttention: true,
      needsYouReason: { cause: "todo" },
    });
    expect(now.needsYouReason).toMatchObject({
      note: expect.stringContaining("Ask the team first"),
    });
  });

  it("GivenNoRecommendation_WhenFiled_ThenItWaitsInTheInboxSaysSoAndApplyRecommendedSkipsIt", async () => {
    const { made } = await build([decisionStep({ ...decision, recommendation: null })]);
    expect(made.needsAttention).toBe(true);
    const [q] = await questionsOn(made);
    expect(q!.recommendation).toBeNull();
    expect(q!.context).toContain(NO_RECOMMENDATION);
    expect(recommendedOption(q!)).toBeNull();
  });

  it("GivenAMalformedDecision_WhenTheBuildReports_ThenItIsFiledAsAStepForAndyAndTheBuildStands", async () => {
    const { made } = await build([decisionStep({ ...decision, question: "Sort the steps" })]);
    expect(made).toMatchObject({ needsAttention: true, needsYouReason: { cause: "todo" } });
    expect(await questionsOn(made)).toEqual([]);
  });

  it("GivenAStepThatIsNoDecision_WhenTheBuildReports_ThenItStaysATodoWithMoveToDone", async () => {
    const { made } = await build([
      { step: "Add the registry token", onlyAndy: true, why: "Only Andy holds it", decision: null },
    ]);
    expect(made).toMatchObject({ needsAttention: true, needsYouReason: { cause: "todo" } });
    expect(await questionsOn(made)).toEqual([]);
  });

  it("GivenTheTrackerRefusesTheQuestion_WhenFiled_ThenTheTicketFallsBackToAStepForAndy", async () => {
    vi.spyOn(tracker, "askQuestion").mockRejectedValueOnce(new Error("store down"));
    const { made } = await build([decisionStep()]);
    const now = await reread(made);
    expect(now).toMatchObject({ needsAttention: true, needsYouReason: { cause: "todo" } });
  });

  it("GivenTheTicketChangesWhileAClosingAnswerLands_WhenAndyAnswers_ThenTheAnswerStandsAndTheTicketStaysHisStep", async () => {
    const { made } = await build([decisionStep()]);
    const [q] = await questionsOn(made);
    const update = tracker.updateTicket.bind(tracker);
    vi.spyOn(tracker, "updateTicket").mockImplementation(async (p, id, patch, actor) => {
      if (patch.ifUpdatedAt) throw new WorkTrackerError("conflict", "changed meanwhile");
      return update(p, id, patch, actor);
    });
    const answered = vi.fn(async () => undefined);
    const service = new TicketService(
      tracker,
      null,
      dispatch,
      () => NOW,
      null,
      undefined,
      null,
      answered,
    );
    await expect(service.answer(q!.id, "Keep the order", "ui", "andy")).resolves.toMatchObject({
      status: "answered",
    });
    vi.mocked(tracker.updateTicket).mockRestore();
    const now = await reread(made);
    expect(now).toMatchObject({
      stage: "backlog",
      needsAttention: true,
      needsYouReason: { cause: "todo" },
    });
    expect(now.needsYouReason).toMatchObject({ note: expect.stringContaining("move it to Done") });
    expect(answered).toHaveBeenCalled();
  });
});
