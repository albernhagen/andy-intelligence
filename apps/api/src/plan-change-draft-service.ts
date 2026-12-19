import { PLAN_CHANGE_LIMITS, type EventActor, type PlanChangeDraftResult } from "@andy/contracts";
import {
  DomainError,
  PLAN_CHANGE_SYSTEM,
  PROPOSE_PLAN_CHANGE_TOOL,
  planChangeMessages,
  planChangeProposal,
  type PlanChangeService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { OFF_NO_GATEWAY } from "./milestone-interview-service";

/**
 * Plan this change (AI-774, ADR-0311): one direct model turn through the chat gateway
 * (`epic-chat`, the planning step: run, spend reservation, settle; ADR-0171) drafts the plan
 * change from the pending edits, the milestones, epics and open tickets, and the last draft with
 * Andy's send-back note. A failed or cut-off turn is stored as `failed` with its reason, so the
 * page says why and offers Try again; the edits are kept. No agent-task fallback: with chat off
 * the draft fails with the reason. No cap of its own (ADR-0191): each draft is Andy's action; the
 * gateway's per-turn caps and one chat turn per project at a time apply.
 */
export class PlanChangeDraftService {
  constructor(
    private readonly plans: Pick<PlanChangeService, "startDraft" | "finishDraft" | "failDraft">,
    /** Null: no spend ledger or chat model in this deployment. */
    private readonly chat: Pick<ChatService, "turn"> | null,
  ) {}

  /** Drafts (or, with `note`, redrafts) the project's plan change. */
  async draft(
    projectId: string,
    actor: EventActor,
    note: string | null = null,
  ): Promise<PlanChangeDraftResult> {
    // Refusals (no edits, a draft or approval running, not the owner) throw before any call.
    const { data } = await this.plans.startDraft(projectId, actor, note);
    const fail = async (reason: string): Promise<PlanChangeDraftResult> => {
      await this.plans.failDraft(projectId, reason);
      return { kind: "failed", reason };
    };
    if (!this.chat) return fail(OFF_NO_GATEWAY);
    let turn;
    try {
      turn = await this.chat.turn({
        projectId,
        step: "epic-chat",
        system: PLAN_CHANGE_SYSTEM,
        messages: planChangeMessages(data),
        fetchHosts: [],
        maxOutputTokens: PLAN_CHANGE_LIMITS.maxOutputTokens,
        maxFetches: 0,
        outputTool: PROPOSE_PLAN_CHANGE_TOOL,
        onEvent: () => {},
      });
    } catch (err) {
      await this.plans.failDraft(projectId, "the model turn didn't start");
      throw err;
    }
    if (turn.kind === "off" || turn.kind === "failed") return fail(turn.reason);
    if (turn.stop === "max_tokens") {
      return fail(
        "the draft was cut off at the output cap: send it back asking for fewer tickets, or plan fewer edits at once",
      );
    }
    if (turn.stop !== "end") return fail(`the model stopped early (${turn.stop})`);
    const checked = planChangeProposal(turn.toolInput);
    if ("problem" in checked) return fail(checked.problem);
    try {
      const planChange = await this.plans.finishDraft(projectId, checked.proposal, actor);
      return {
        kind: "done",
        planChange,
        reply: turn.text.slice(0, PLAN_CHANGE_LIMITS.reply),
      };
    } catch (err) {
      if (err instanceof DomainError) {
        return { kind: "failed", reason: `the draft wasn't stored: ${err.message}` };
      }
      throw err;
    }
  }
}
