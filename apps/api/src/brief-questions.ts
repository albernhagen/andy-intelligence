import { z } from "@hono/zod-openapi";
import { BriefDraft, Run, type DraftAnswerRequest, type EventActor } from "@andy/contracts";
import {
  BRIEF_CHAT_REDRAFT_MESSAGE,
  DomainError,
  draftRedraftable,
  type BriefService,
  type RunService,
} from "@andy/domain";
import type { BriefChatService } from "./brief-chat-service";

/**
 * A brief draft's questions (AI-502, ADR-0198; the plan's twin: `PlanQuestions`, AI-486): Andy
 * answers the draft's open decisions, and answering the last required one redrafts the brief with
 * every answer, as the one who answered. Web (`POST …/brief/draft/answers`, `…/brief/draft/redraft`)
 * and MCP (`answer_brief_question`, `redraft_brief`) share this class, so both offer the same
 * controls.
 *
 * The redraft goes where Andy drafts: a brief chat turn (seconds, direct on the Claude API,
 * ADR-0174) when chat is on, else a draft-brief agent task. A refused or failed redraft leaves the
 * answer standing and the draft redraftable, so "Redraft with answers" can try again. No cap of its
 * own (ADR-0191): every redraft is Andy's action; the chat and task caps still apply.
 */

/**
 * A draft-brief task started by Andy's last required answer: his notes live only in his browser,
 * so the previous draft (its research keeps his whole list of ideas) and the answers stand in.
 */
export const BRIEF_REDRAFT_NOTES =
  "(Redraft from answers: work from the previous draft; its research summary holds Andy's notes.)";

export const BriefRedraftOutcome = z.discriminatedUnion("kind", [
  /** A chat turn redrafted the brief: `draft` is the new one. */
  z.object({ kind: z.literal("chat"), reply: z.string(), draft: BriefDraft }),
  /** A draft-brief agent task is redrafting it; its draft replaces this one when it ends. */
  z.object({ kind: z.literal("task"), run: Run }),
  /** Nothing redrafted, and why; the answers stand. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type BriefRedraftOutcome = z.infer<typeof BriefRedraftOutcome>;

export const BriefAnswerResult = z.object({
  draft: BriefDraft,
  /** Null: the answer settled no last open decision, so nothing was redrafted. */
  redraft: BriefRedraftOutcome.nullable(),
});
export type BriefAnswerResult = z.infer<typeof BriefAnswerResult>;

export class BriefQuestions {
  constructor(
    private readonly brief: Pick<BriefService, "answer" | "draft">,
    private readonly chat: Pick<BriefChatService, "view" | "turn">,
    private readonly runs: Pick<RunService, "requestProjectTask">,
  ) {}

  /** Records the answer; when it settles the last open decision, redrafts with every answer. */
  async answer(
    projectId: string,
    input: DraftAnswerRequest,
    actor: EventActor,
  ): Promise<BriefAnswerResult> {
    const answered = await this.brief.answer(projectId, input, actor);
    if (!answered.redraftDue) return { draft: answered.draft, redraft: null };
    const redraft = await this.start(projectId, actor);
    const draft = redraft.kind === "chat" ? redraft.draft : answered.draft;
    return { draft, redraft };
  }

  /**
   * "Redraft with answers": refused unless the draft has an answer and no required question open
   * (before that, answering is the way on).
   */
  async redraft(projectId: string, actor: EventActor): Promise<BriefRedraftOutcome> {
    const draft = await this.brief.draft(projectId, actor);
    if (!draft || !draftRedraftable(draft.output.questions, draft.answers)) {
      throw new DomainError(
        "not_acceptable",
        "the brief can be redrafted once it has an answer and every required question is answered",
      );
    }
    return this.start(projectId, actor);
  }

  private async start(projectId: string, actor: EventActor): Promise<BriefRedraftOutcome> {
    const view = await this.chat.view(projectId, actor);
    if (view.status.on) {
      try {
        const turn = await this.chat.turn(projectId, actor, BRIEF_CHAT_REDRAFT_MESSAGE, () => {});
        if (turn.kind === "done") {
          if (turn.draft && !turn.draftProblem) {
            return { kind: "chat", reply: turn.reply, draft: turn.draft };
          }
          return { kind: "failed", reason: turn.draftProblem ?? "Claude didn't redraft the brief" };
        }
        if (turn.kind === "failed") return { kind: "failed", reason: turn.reason };
        // Off since the view: the agent task below.
      } catch (err) {
        // A turn already running (a double click on the last answer): that turn is the redraft,
        // so this one starts nothing (ADR-0028: one chat turn per project).
        if (err instanceof DomainError && err.code === "run_limit") {
          return { kind: "failed", reason: err.message };
        }
        // A conversation at its cap: the agent task drafts instead of stopping here.
        if (!(err instanceof DomainError && err.code === "not_acceptable")) throw err;
      }
    }
    try {
      const run = await this.runs.requestProjectTask(
        projectId,
        "draft-brief",
        { notes: BRIEF_REDRAFT_NOTES, feedback: BRIEF_CHAT_REDRAFT_MESSAGE },
        actor,
      );
      return { kind: "task", run };
    } catch (err) {
      if (err instanceof DomainError) return { kind: "failed", reason: err.message };
      throw err;
    }
  }
}
