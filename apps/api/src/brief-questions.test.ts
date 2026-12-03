import type { BriefDraft, Run } from "@andy/contracts";
import { BRIEF_CHAT_REDRAFT_MESSAGE, BRIEF_REDRAFT_NOTES, DomainError } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { BriefQuestions } from "./brief-questions";

/** AI-502: where a due brief redraft goes, with the chat and the task path stubbed. */

const required = {
  question: "Which cloud?",
  required: true,
  context: "The notes don't say.",
  options: [
    { label: "GCP", consequence: "Cloud Run." },
    { label: "AWS", consequence: "Lambda." },
  ],
  recommendation: { answer: "GCP", reason: "Like the others." },
};
const draft = {
  runId: "run-0",
  draftedAt: "2026-12-03T10:00:00.000Z",
  output: { questions: [required] },
  answers: [],
} as unknown as BriefDraft;
const answered = {
  ...draft,
  answers: [{ question: 0, answer: "GCP", answeredBy: "user:andy", answeredAt: draft.draftedAt }],
};
const redrafted = { ...draft, runId: "run-chat", draftedAt: "2026-12-03T10:01:00.000Z" };
const run = { id: "run-1", projectId: "trl" } as Run;
const input = { draftedAt: draft.draftedAt, question: 0, answer: "GCP" };

function setup(opts: { chatOn: boolean; turn?: () => Promise<unknown>; stored?: BriefDraft }) {
  const brief = {
    answer: vi.fn(async () => ({ draft: answered, redraftDue: true })),
    draft: vi.fn(async () => opts.stored ?? draft),
  };
  const chat = {
    view: vi.fn(async () => ({
      status: opts.chatOn ? { on: true as const } : { on: false as const, reason: "off" },
      chat: null,
      draft,
    })),
    turn: vi.fn(opts.turn ?? (async () => ({ kind: "off", reason: "off" }))),
  };
  const runs = { requestProjectTask: vi.fn(async () => run) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a loose stub of the chat service
  const questions = new BriefQuestions(brief, chat as any, runs);
  return { questions, brief, chat, runs };
}

describe("BriefQuestions", () => {
  it("GivenChatOn_WhenTheLastRequiredIsAnswered_ThenAChatTurnRedraftsAndItsDraftComesBack", async () => {
    const s = setup({
      chatOn: true,
      turn: async () => ({ kind: "done", reply: "Done.", draft: redrafted, draftProblem: null }),
    });
    const out = await s.questions.answer("trl", input, "user:andy");
    expect(out).toEqual({
      draft: redrafted,
      redraft: { kind: "chat", reply: "Done.", draft: redrafted },
    });
    expect(s.chat.turn).toHaveBeenCalledWith(
      "trl",
      "user:andy",
      BRIEF_CHAT_REDRAFT_MESSAGE,
      expect.any(Function),
    );
    expect(s.runs.requestProjectTask).not.toHaveBeenCalled();
  });

  it("GivenChatOff_WhenTheLastRequiredIsAnswered_ThenADraftBriefTaskRedrafts", async () => {
    const s = setup({ chatOn: false });
    const out = await s.questions.answer("trl", input, "user:andy");
    expect(out).toEqual({ draft: answered, redraft: { kind: "task", run } });
    expect(s.runs.requestProjectTask).toHaveBeenCalledWith(
      "trl",
      "draft-brief",
      { notes: BRIEF_REDRAFT_NOTES, feedback: BRIEF_CHAT_REDRAFT_MESSAGE },
      "user:andy",
    );
  });

  it("GivenTheChatAtItsCapOrATurnWithoutADraft_ThenTheTaskOrFailedWithWhy", async () => {
    const capped = setup({
      chatOn: true,
      turn: async () => {
        throw new DomainError("not_acceptable", "this conversation has its 20 messages");
      },
    });
    expect((await capped.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "task",
      run,
    });
    const kept = setup({
      chatOn: true,
      turn: async () => ({
        kind: "done",
        reply: "Hm.",
        draft,
        draftProblem: "Claude didn't hand back a draft this turn",
      }),
    });
    expect((await kept.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "failed",
      reason: "Claude didn't hand back a draft this turn",
    });
    const refused = setup({ chatOn: false });
    refused.runs.requestProjectTask.mockRejectedValueOnce(
      new DomainError("run_limit", "a draft-brief task is in flight"),
    );
    expect((await refused.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "failed",
      reason: "a draft-brief task is in flight",
    });
  });

  it("GivenAChatTurnAlreadyRunning_WhenTheLastAnswerIsSentTwice_ThenTheSecondStartsNothing", async () => {
    const s = setup({
      chatOn: true,
      turn: async () => {
        throw new DomainError("run_limit", "a chat turn is already running for this project");
      },
    });
    expect((await s.questions.answer("trl", input, "user:andy")).redraft).toEqual({
      kind: "failed",
      reason: "a chat turn is already running for this project",
    });
    expect(s.runs.requestProjectTask).not.toHaveBeenCalled();
  });

  it("GivenAnAnswerThatSettlesNothing_ThenNoRedraft", async () => {
    const s = setup({ chatOn: true });
    s.brief.answer.mockResolvedValueOnce({ draft: answered, redraftDue: false });
    expect(await s.questions.answer("trl", input, "user:andy")).toEqual({
      draft: answered,
      redraft: null,
    });
    expect(s.chat.view).not.toHaveBeenCalled();
  });

  it("GivenNoAnswerYet_WhenRedraftedByHand_ThenRefused_AndWithOneItRedrafts", async () => {
    const none = setup({ chatOn: false });
    await expect(none.questions.redraft("trl", "user:andy")).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect(none.runs.requestProjectTask).not.toHaveBeenCalled();
    const ready = setup({ chatOn: false, stored: answered });
    expect(await ready.questions.redraft("trl", "user:andy")).toEqual({ kind: "task", run });
  });
});
