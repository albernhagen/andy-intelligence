import {
  MILESTONE_INTERVIEW_LIMITS,
  WorkTrackerError,
  milestoneInterviewQuestions,
  milestoneInterviewTicketCount,
  notFound,
  type ChatEvent,
  type EventActor,
  type Milestone,
  type MilestoneInterviewAcceptResult,
  type MilestoneInterviewAnswerRequest,
  type MilestoneInterviewAnswerResult,
  type MilestoneInterviewDraft,
  type MilestoneInterviewProposal,
  type MilestoneInterviewTurnResult,
  type MilestoneInterviewView,
  type Project,
  type WaitingMilestoneInterview,
  type WorkTracker,
} from "@andy/contracts";
import {
  AutoPlanRefused,
  DomainError,
  MILESTONE_INTERVIEW_SYSTEM,
  PROPOSE_BREAKDOWN_TOOL,
  REDRAFT_NOTE,
  breakdownFromInterview,
  milestoneInterviewMessage,
  milestoneInterviewMessages,
  milestoneAcceptRunning,
  milestoneInterviewProblem,
  milestoneInterviewTurnRefusal,
  can,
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

/** The message auto-plan's milestone draft sends in place of Andy's (AI-546). */
const AUTO_PLAN_NOTE =
  "Auto-plan: draft this milestone's epics and each epic's child tickets from the brief and the milestone. Ask every open decision as a question rather than choosing silently.";

export const OFF_NO_GATEWAY = "chat needs the spend ledger and the Claude API adapter";

export class MilestoneInterviewService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "listTickets" | "listProjects">,
    private readonly milestones: Pick<MilestoneService, "list">,
    private readonly interviews: Pick<MilestoneInterviews, "recordTurn" | "clear" | "recordAnswer">,
    private readonly accepts: Pick<MilestoneInterviewAccepts, "start">,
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
      return {
        status,
        chat: stored?.chat ?? null,
        draft: stored?.draft ?? null,
        busyWith: null,
        accepting: stored?.accept
          ? {
              created: stored.accept.ticketIds.length,
              total: stored.draft ? milestoneInterviewTicketCount(stored.draft.proposal) : 0,
              running: milestoneAcceptRunning(stored.accept, this.now()),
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
    this.refuse(project, milestone, all, this.compose(project, milestoneId, message));
  }

  /**
   * Andy's message with the answers he gave the draft's questions before it (AI-485): what a turn
   * sends and stores, so Claude gets every answer, and the conversation shows them.
   */
  private compose(project: Project, milestoneId: string, note: string): string {
    const stored = project.milestoneInterview;
    const draft = stored?.milestoneId === milestoneId ? stored.draft : null;
    return milestoneInterviewMessage(draft, note);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    note: string,
    onEvent: (event: ChatEvent) => void,
    /** Auto-plan's first draft (AI-546): as `system`, with no owner check. */
    { auto = false }: { auto?: boolean } = {},
  ): Promise<MilestoneInterviewTurnResult> {
    const { project, milestone, all } = await this.own(projectId, milestoneId, actor, auto);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const message = this.compose(project, milestoneId, note);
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
            message,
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
   * Auto-plan's first draft of a milestone's epics (AI-546, ADR-0209): one turn as `system`
   * with the fixed auto-plan note; throws with the reason when it can't run (chat off, a cap).
   */
  async autoDraft(projectId: string, milestoneId: string): Promise<void> {
    let result: MilestoneInterviewTurnResult;
    try {
      result = await this.turn(projectId, milestoneId, "system", AUTO_PLAN_NOTE, () => {}, {
        auto: true,
      });
    } catch (err) {
      // Refused before the call (another interview, a cap on the conversation): nothing spent.
      if (err instanceof DomainError) throw new AutoPlanRefused(err.message);
      throw err;
    }
    if (result.kind === "off") throw new AutoPlanRefused(result.reason);
    // Failed after the gateway may have spent: the claim stays, so it's tried once a day at most.
    if (result.kind === "failed") throw new Error(result.reason);
  }

  /**
   * Andy answers one of the draft's questions (AI-485, ADR-0191). The answer is stored on the
   * draft; when it settles the last required one (or the last one, with none required), a redraft
   * turn runs now with every answer, as Andy, and its result comes back with the draft. A redraft
   * that can't run (a cap, chat off) answers failed or off; the answers stay for the next message.
   * No cap of its own: each redraft is started by Andy's answer, within the interview's caps.
   * AI-863: `redraft: false` (the web) stores the answer and reports `due` only; the web then
   * streams the redraft as an interview turn, so the page never waits on a silent request.
   */
  async answer(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    request: MilestoneInterviewAnswerRequest,
    via: "ui" | "mcp",
  ): Promise<MilestoneInterviewAnswerResult> {
    await this.own(projectId, milestoneId, actor);
    const recorded = await this.interviews.recordAnswer(projectId, milestoneId, actor, {
      runId: request.runId,
      index: request.question,
      answer: request.answer,
      via,
    });
    if (!recorded.due || request.redraft === false) {
      return { draft: recorded.draft, redraft: null, due: recorded.due };
    }
    let redraft: MilestoneInterviewTurnResult;
    try {
      redraft = await this.turn(projectId, milestoneId, actor, REDRAFT_NOTE, () => {});
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      redraft = { kind: "failed", reason: err.message };
    }
    const draft = redraft.kind === "done" && redraft.draft ? redraft.draft : recorded.draft;
    return { draft, redraft, due: true };
  }

  /**
   * Every milestone interview with a draft (AI-485; AI-546: questions Andy hasn't answered, or
   * none left and the draft ready to accept), across projects, for the Needs-you inbox. An accept under way leaves it out. The interview is the
   * owner's, so anyone else gets an empty list (not an error: every inbox and status read calls it).
   */
  async waiting(actor: EventActor): Promise<WaitingMilestoneInterview[]> {
    if (!can(actor, "start_run", null)) return [];
    const out: WaitingMilestoneInterview[] = [];
    for (const project of await this.tracker.listProjects()) {
      const stored = project.milestoneInterview;
      if (!stored?.draft || stored.accept) continue;
      // AI-546: a draft with nothing left to answer waits too, for Andy to accept it.
      const open = milestoneInterviewQuestions(stored.draft).filter((q) => !q.answer);
      const milestone = (await this.milestones.list(project.id)).find(
        (m) => m.id === stored.milestoneId,
      );
      if (!milestone) continue;
      out.push({
        projectId: project.id,
        projectKey: project.key,
        milestoneId: milestone.id,
        milestoneName: milestone.name,
        open: open.length,
        requiredOpen: open.filter((q) => q.required).length,
        // AI-758: what Autopilot's rule reads ("Why you").
        draftedAt: stored.draft.draftedAt,
        epics: stored.draft.proposal.epics.length,
        answered: stored.draft.answers.length,
      });
    }
    return out;
  }

  /**
   * Andy accepts the proposal (AI-452): its epics are created on the milestone and each epic's
   * stories under it, once, then the interview is removed. With a queue that happens in the
   * background and this returns `queued` at once (AI-893). Refused with the reason, nothing
   * created and the draft kept, when it can't be. No model call: it costs nothing.
   */
  async accept(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
  ): Promise<MilestoneInterviewAcceptResult> {
    await this.own(projectId, milestoneId, actor);
    // AI-893: Andy's part ends at the click; the tickets are created in the background.
    return this.accepts.start(projectId, milestoneId, actor);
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

  private async own(projectId: string, milestoneId: string, actor: EventActor, auto = false) {
    if (!auto) requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const all = await this.milestones.list(projectId);
    const milestone = all.find((m) => m.id === milestoneId);
    if (!milestone) throw notFound("milestone", milestoneId);
    return { project, milestone, all };
  }
}
