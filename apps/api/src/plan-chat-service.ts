import {
  PLAN_CHAT_LIMITS,
  WorkTrackerError,
  type ChatEvent,
  type EventActor,
  type PlanChatTurnResult,
  type PlanChatView,
  type ProjectPlanProposal,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  PLAN_CHAT_FIRST_MESSAGE,
  PLAN_CHAT_SYSTEM,
  PROPOSE_PLAN_TOOL,
  planChatMessages,
  planChatTurnRefusal,
  planFromChat,
  requireCan,
  type BriefService,
  type ProjectPlanService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * The plan chat (AI-432, ADR-0179): one message from Andy, one streamed Claude turn through the
 * chat gateway (`ChatService`: run, spend reservation, settle) over the brief on the default
 * branch, then the conversation and the plan Claude handed back are stored on the project, the
 * plan as the proposal Andy approves or parks. Owner only, as the plan's decision is. Nothing is
 * fetched: the brief is read by the control plane and sent as untrusted data.
 *
 * Caps (ADR-0028): `PLAN_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn, one turn in flight per project. The turn itself is `storedChatTurn`.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and the Claude API adapter";

export class PlanChatService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly plans: Pick<ProjectPlanService, "recordChatTurn" | "clearChat">,
    private readonly brief: Pick<BriefService, "merged">,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The conversation, the project's plan and whether chat is on now. */
  async view(projectId: string, actor: EventActor): Promise<PlanChatView> {
    const project = await this.ownProject(projectId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "plan-chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return { status, chat: project.planChat, plan: project.projectPlan };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(projectId: string, actor: EventActor, message: string): Promise<void> {
    const project = await this.ownProject(projectId, actor);
    const refused = planChatTurnRefusal(project.planChat, project.projectPlan, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. No message: plan from the brief. */
  async turn(
    projectId: string,
    actor: EventActor,
    text: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<PlanChatTurnResult> {
    const project = await this.ownProject(projectId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const message = text.trim() || PLAN_CHAT_FIRST_MESSAGE;
    const stored = project.planChat;
    const refused = planChatTurnRefusal(stored, project.projectPlan, message);
    if (refused) throw new DomainError("not_acceptable", refused);
    // Read fresh each turn: the brief may have been revised since the last round.
    const brief = await this.brief.merged(projectId);
    if ("problem" in brief) return { kind: "failed", reason: brief.problem };

    // A rejected plan is not what a new conversation starts from; its reason is Andy's to give.
    const current =
      project.projectPlan?.status === "proposed" ? project.projectPlan.proposal : null;
    // AI-486: answers given after this point missed the turn's prompt; the record carries them.
    const since = this.now().toISOString();
    const result = await storedChatTurn<ProjectPlanProposal, PlanChatView["plan"]>({
      chat: this.chat,
      projectId,
      step: "plan-chat",
      stored,
      message,
      system: PLAN_CHAT_SYSTEM,
      outputTool: PROPOSE_PLAN_TOOL,
      hosts: [],
      messages: planChatMessages(stored, brief.text, current, message, project.projectPlan),
      limits: { ...PLAN_CHAT_LIMITS, maxFetches: 0, fetchedPerTurn: 0, url: 0 },
      now: this.now,
      onEvent,
      parse: (input) => {
        const parsed = planFromChat(input);
        return { output: parsed.proposal, problem: parsed.problem };
      },
      record: async (expectedRev, chat, plan) => {
        const written = await this.plans.recordChatTurn(
          projectId,
          expectedRev,
          chat,
          plan?.output ?? null,
          actor,
          since,
        );
        return { stored: written.stored, value: written.plan };
      },
      silentReply: "I updated the plan.",
      droppedReason:
        "the chat was started over or the plan was decided while Claude answered, so this reply was dropped",
      changedReason: "the plan chat changed just now: send it again",
    });
    if (result.kind !== "done") return result;
    return {
      kind: "done",
      reply: result.reply,
      stop: result.stop,
      chat: result.chat,
      plan: result.value,
      planProblem: result.problem,
    };
  }

  /** Starts over: the conversation goes, the plan stays. */
  async clear(projectId: string, actor: EventActor): Promise<void> {
    await this.plans.clearChat(projectId, actor);
  }

  private async ownProject(projectId: string, actor: EventActor) {
    requireCan(actor, "decide_plan", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}
