import { z } from "@hono/zod-openapi";
import { ProjectPlan, Run, type DraftAnswerRequest, type EventActor } from "@andy/contracts";
import {
  DomainError,
  PLAN_CHAT_REDRAFT_MESSAGE,
  planRedraftable,
  type ProjectPlanService,
  type RunService,
} from "@andy/domain";
import type { PlanChatService } from "./plan-chat-service";

/**
 * A project plan's questions (AI-486, ADR-0191): Andy answers the plan's open decisions, and
 * answering the last required one redrafts the plan with every answer, as the one who answered.
 * Web (`POST …/plan/answers`, `…/plan/redraft`) and MCP (`answer_plan_question`,
 * `redraft_project_plan`) share this class, so both offer the same controls.
 *
 * The redraft goes where Andy plans: a plan chat turn (seconds, direct on the Claude API,
 * ADR-0179) when chat is on, else a plan-project agent task. A refused or failed redraft leaves
 * the answer standing and the plan redraftable, so "Redraft with answers" can try again. No cap
 * of its own (ADR-0191): every redraft is Andy's action; the chat and task caps still apply.
 */

export const PlanRedraftOutcome = z.discriminatedUnion("kind", [
  /** A chat turn redrafted the plan: `plan` is the new one. */
  z.object({ kind: z.literal("chat"), reply: z.string(), plan: ProjectPlan }),
  /** A plan-project agent task is redrafting it; its plan replaces this one when it ends. */
  z.object({ kind: z.literal("task"), run: Run }),
  /** Nothing redrafted, and why; the answers stand. */
  z.object({ kind: z.literal("failed"), reason: z.string() }),
]);
export type PlanRedraftOutcome = z.infer<typeof PlanRedraftOutcome>;

export const PlanAnswerResult = z.object({
  plan: ProjectPlan,
  /** Null: the answer settled no last open decision, so nothing was redrafted. */
  redraft: PlanRedraftOutcome.nullable(),
});
export type PlanAnswerResult = z.infer<typeof PlanAnswerResult>;

export class PlanQuestions {
  constructor(
    private readonly plans: Pick<ProjectPlanService, "answer" | "get">,
    private readonly chat: Pick<PlanChatService, "view" | "turn">,
    private readonly runs: Pick<RunService, "requestProjectTask">,
  ) {}

  /** Records the answer; when it settles the last open decision, redrafts with every answer. */
  async answer(
    projectId: string,
    input: DraftAnswerRequest,
    actor: EventActor,
  ): Promise<PlanAnswerResult> {
    const answered = await this.plans.answer(projectId, input, actor);
    if (!answered.redraftDue) return { plan: answered.plan, redraft: null };
    const redraft = await this.start(projectId, actor);
    const plan = redraft.kind === "chat" ? redraft.plan : answered.plan;
    return { plan, redraft };
  }

  /**
   * "Redraft with answers": refused unless the waiting plan has an answer and no required
   * question open (before that, answering is the way on).
   */
  async redraft(projectId: string, actor: EventActor): Promise<PlanRedraftOutcome> {
    const plan = await this.plans.get(projectId);
    if (!plan || !planRedraftable(plan)) {
      throw new DomainError(
        "not_acceptable",
        "the plan can be redrafted once it has an answer and every required question is answered",
      );
    }
    return this.start(projectId, actor);
  }

  private async start(projectId: string, actor: EventActor): Promise<PlanRedraftOutcome> {
    const view = await this.chat.view(projectId, actor);
    if (view.status.on) {
      try {
        const turn = await this.chat.turn(projectId, actor, PLAN_CHAT_REDRAFT_MESSAGE, () => {});
        if (turn.kind === "done") {
          if (turn.plan && !turn.planProblem && turn.plan.status === "proposed") {
            return { kind: "chat", reply: turn.reply, plan: turn.plan };
          }
          return { kind: "failed", reason: turn.planProblem ?? "Claude didn't redraft the plan" };
        }
        if (turn.kind === "failed") return { kind: "failed", reason: turn.reason };
        // Off since the view: the agent task below.
      } catch (err) {
        // A conversation at its cap: the agent task drafts instead of stopping here.
        if (!(err instanceof DomainError && err.code === "not_acceptable")) throw err;
      }
    }
    try {
      const run = await this.runs.requestProjectTask(projectId, "plan-project", {}, actor);
      return { kind: "task", run };
    } catch (err) {
      if (err instanceof DomainError) return { kind: "failed", reason: err.message };
      throw err;
    }
  }
}
