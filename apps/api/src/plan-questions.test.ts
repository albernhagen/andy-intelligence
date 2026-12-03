import type { ProjectPlan, Run } from "@andy/contracts";
import { DomainError } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { PlanQuestions } from "./plan-questions";

/** AI-486: where a due redraft goes, with the chat and the task path stubbed. */

const plan = {
  status: "proposed",
  proposedAt: "2026-12-03T10:00:00.000Z",
  proposal: { questions: [] },
  answers: [],
} as unknown as ProjectPlan;
const run = { id: "run-1", projectId: "trl" } as Run;
const input = { draftedAt: plan.proposedAt, question: 0, answer: "Now" };

function setup(opts: { chatOn: boolean; turn?: () => Promise<unknown> }) {
  const plans = {
    answer: vi.fn(async () => ({ plan, redraftDue: true })),
    get: vi.fn(async () => plan),
  };
  const chat = {
    view: vi.fn(async () => ({
      status: opts.chatOn ? { on: true as const } : { on: false as const, reason: "off" },
      chat: null,
      plan,
    })),
    turn: vi.fn(opts.turn ?? (async () => ({ kind: "off", reason: "off" }))),
  };
  const runs = { requestProjectTask: vi.fn(async () => run) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- stubs of the three services
  const questions = new PlanQuestions(plans as any, chat as any, runs as any);
  return { questions, plans, chat, runs };
}

describe("PlanQuestions", () => {
  it("GivenChatOff_WhenTheLastRequiredIsAnswered_ThenAPlanProjectTaskRedrafts", async () => {
    const s = setup({ chatOn: false });
    const out = await s.questions.answer("trl", input, "user:andy");
    expect(out.redraft).toEqual({ kind: "task", run });
    expect(s.chat.turn).not.toHaveBeenCalled();
    expect(s.runs.requestProjectTask).toHaveBeenCalledWith("trl", "plan-project", {}, "user:andy");
  });

  it("GivenTheChatAtItsCap_WhenARedraftIsDue_ThenItFallsBackToTheTask", async () => {
    const s = setup({
      chatOn: true,
      turn: async () => {
        throw new DomainError("not_acceptable", "this conversation has its 20 messages");
      },
    });
    const out = await s.questions.answer("trl", input, "user:andy");
    expect(out.redraft).toEqual({ kind: "task", run });
  });

  it("GivenAFailedTurnOrARefusedTask_ThenFailedWithWhy_AndOtherErrorsThrow", async () => {
    const failed = setup({ chatOn: true, turn: async () => ({ kind: "failed", reason: "502" }) });
    expect((await failed.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "failed",
      reason: "502",
    });
    expect(failed.runs.requestProjectTask).not.toHaveBeenCalled();

    const refused = setup({ chatOn: false });
    refused.runs.requestProjectTask.mockRejectedValueOnce(
      new DomainError("run_limit", "a plan-project task is in flight"),
    );
    expect((await refused.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "failed",
      reason: "a plan-project task is in flight",
    });

    const broken = setup({
      chatOn: true,
      turn: async () => {
        throw new Error("boom");
      },
    });
    await expect(broken.questions.answer("trl", input, "user:andy")).rejects.toThrow("boom");
  });

  it("GivenNoAnswerYet_WhenRedraftedByHand_ThenRefused", async () => {
    const s = setup({ chatOn: false });
    await expect(s.questions.redraft("trl", "user:andy")).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect(s.runs.requestProjectTask).not.toHaveBeenCalled();
  });
});
