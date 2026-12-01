import {
  MILESTONE_INTERVIEW_LIMITS,
  WorkTrackerError,
  milestoneInterviewTicketCount,
  notFound,
  type ChatEvent,
  type EventActor,
  type Milestone,
  type MilestoneInterviewAcceptResult,
  type MilestoneInterviewDraft,
  type MilestoneInterviewProposal,
  type MilestoneInterviewTurnResult,
  type MilestoneInterviewView,
  type Project,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  MILESTONE_INTERVIEW_SYSTEM,
  PROPOSE_BREAKDOWN_TOOL,
  breakdownFromInterview,
  milestoneInterviewMessages,
  milestoneInterviewProblem,
  milestoneInterviewTurnRefusal,
  requireCan,
  type BriefService,
  type MilestoneInterviewAccepts,
  type MilestoneInterviews,
  type MilestoneService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * The milestone interview (AI-434, ADR-0181): one message from Andy, one streamed Claude turn
 * through the chat gateway (`ChatService`: run, spend reservation, settle) over the brief on the
 * default branch, the milestone and its neighbours, then the conversation and the proposal Claude
 * handed back (the spec so far, open questions, epics and their stories) are stored on the
 * project as a draft. Nothing is created until Andy accepts (`accept`, AI-452, ADR-0182: the epics
 * and stories, once). Owner only. Nothing is
 * fetched: the control plane reads the context and sends it as untrusted data.
 *
 * Caps (ADR-0028): `MILESTONE_INTERVIEW_LIMITS` per interview (messages, characters, spend), the
 * gateway's per turn, one turn in flight per project, one interview per project at a time.
 */

export const OFF_NO_GATEWAY = "chat needs the spend ledger and the Claude API adapter";

export class MilestoneInterviewService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "listTickets">,
    private readonly milestones: Pick<MilestoneService, "list">,
    private readonly interviews: Pick<MilestoneInterviews, "recordTurn" | "clear">,
    private readonly accepts: Pick<MilestoneInterviewAccepts, "accept">,
    private readonly brief: Pick<BriefService, "merged">,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** This milestone's conversation and proposal, and whether chat is on now. */
  async view(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
  ): Promise<MilestoneInterviewView> {
    const { project, all } = await this.own(projectId, milestoneId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "milestone-chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    const stored = project.milestoneInterview;
    if (!stored || stored.milestoneId === milestoneId) {
      const lease = stored?.accept?.leaseUntil;
      return {
        status,
        chat: stored?.chat ?? null,
        draft: stored?.draft ?? null,
        busyWith: null,
        accepting: stored?.accept
          ? {
              created: stored.accept.ticketIds.length,
              total: stored.draft ? milestoneInterviewTicketCount(stored.draft.proposal) : 0,
              running: !!lease && Date.parse(lease) > this.now().getTime(),
            }
          : null,
      };
    }
    const other = all.find((m) => m.id === stored.milestoneId);
    return {
      status,
      chat: null,
      draft: null,
      busyWith: { milestoneId: stored.milestoneId, name: other?.name ?? "another milestone" },
      accepting: null,
    };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    message: string,
  ): Promise<void> {
    const { project, milestone, all } = await this.own(projectId, milestoneId, actor);
    this.refuse(project, milestone, all, message);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<MilestoneInterviewTurnResult> {
    const { project, milestone, all } = await this.own(projectId, milestoneId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    this.refuse(project, milestone, all, message);
    const stored = project.milestoneInterview;
    // Read fresh each turn: the brief and the board may have changed since the last round.
    const brief = await this.brief.merged(projectId);
    if ("problem" in brief) return { kind: "failed", reason: brief.problem };
    const tickets = await this.tracker.listTickets(projectId, { archived: false });
    const epics = tickets
      .filter(
        (t) =>
          t.type === "epic" &&
          !t.parentId &&
          t.milestoneId === milestoneId &&
          t.stage !== "cancelled",
      )
      .map((t) => ({ title: t.title, outcome: t.outcome ?? null }));

    const result = await storedChatTurn<MilestoneInterviewProposal, MilestoneInterviewDraft | null>(
      {
        chat: this.chat,
        projectId,
        step: "milestone-chat",
        stored: stored?.chat ?? null,
        message,
        system: MILESTONE_INTERVIEW_SYSTEM,
        outputTool: PROPOSE_BREAKDOWN_TOOL,
        hosts: [],
        messages: milestoneInterviewMessages(
          stored?.chat ?? null,
          {
            brief: brief.text,
            milestone,
            others: all.filter((m) => m.id !== milestoneId && m.status !== "parked"),
            epics,
          },
          stored?.draft?.proposal ?? null,
          message,
        ),
        limits: { ...MILESTONE_INTERVIEW_LIMITS, maxFetches: 0, fetchedPerTurn: 0, url: 0 },
        now: this.now,
        onEvent,
        parse: (input) => {
          const parsed = breakdownFromInterview(input);
          return { output: parsed.proposal, problem: parsed.problem };
        },
        record: async (expectedRev, chat, proposal) => {
          const written = await this.interviews.recordTurn(
            projectId,
            milestoneId,
            expectedRev,
            chat,
            proposal ? { proposal: proposal.output, runId: proposal.runId } : null,
          );
          return { stored: written.stored, value: written.draft };
        },
        silentReply: "I updated the proposal.",
        droppedReason:
          "the interview was started over while Claude answered, so this reply was dropped",
        changedReason: "the interview changed just now: send it again",
      },
    );
    if (result.kind !== "done") return result;
    return {
      kind: "done",
      reply: result.reply,
      stop: result.stop,
      chat: result.chat,
      draft: result.value,
      draftProblem: result.problem,
    };
  }

  /**
   * Andy accepts the proposal (AI-452): its epics are created on the milestone and each epic's
   * stories under it, once, then the interview is removed. Refused with the reason, nothing
   * created and the draft kept, when it can't be. No model call: it costs nothing.
   */
  async accept(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
  ): Promise<MilestoneInterviewAcceptResult> {
    await this.own(projectId, milestoneId, actor);
    return this.accepts.accept(projectId, milestoneId, actor);
  }

  /** Starts over: the conversation and its proposal go; tickets an accept already created stay. */
  async clear(projectId: string, milestoneId: string, actor: EventActor): Promise<void> {
    await this.own(projectId, milestoneId, actor);
    await this.interviews.clear(projectId, milestoneId, actor);
  }

  private refuse(project: Project, milestone: Milestone, all: Milestone[], message: string): void {
    const problem = milestoneInterviewProblem(milestone);
    if (problem) throw new DomainError("not_acceptable", problem);
    const stored = project.milestoneInterview;
    if (stored && stored.milestoneId !== milestone.id) {
      const name = all.find((m) => m.id === stored.milestoneId)?.name ?? "another milestone";
      throw new DomainError(
        "not_acceptable",
        `an interview for ${name} is under way: finish it or start it over first (one at a time)`,
      );
    }
    if (stored?.accept) {
      throw new DomainError(
        "not_acceptable",
        "this proposal is being accepted: accept it again to finish, or start over",
      );
    }
    const refused = milestoneInterviewTurnRefusal(stored?.chat ?? null, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  private async own(projectId: string, milestoneId: string, actor: EventActor) {
    requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const all = await this.milestones.list(projectId);
    const milestone = all.find((m) => m.id === milestoneId);
    if (!milestone) throw notFound("milestone", milestoneId);
    return { project, milestone, all };
  }
}
