import {
  EPIC_CHAT_LIMITS,
  WorkTrackerError,
  type ChatEvent,
  type EpicDraftResult,
  type EpicDraftStatus,
  type EventActor,
  type Project,
  type RunStore,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  EPIC_CHAT_SYSTEM,
  PROPOSE_TICKETS_TOOL,
  epicChatMessages,
  epicChatProposal,
  isInFlight,
  requireCan,
  type BriefService,
  type EpicBreakdownService,
  type RunService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { OFF_NO_GATEWAY } from "./milestone-interview-service";

/**
 * Drafting an epic's tickets (AI-527, ADR-0205). When chat is on, one direct Claude turn through
 * the chat gateway (`epic-chat`: run, spend reservation, settle; ADR-0171) drafts or redrafts the
 * breakdown and it is stored at once as the waiting draft; the reply streams to the caller. When
 * chat is off, a plan-epic agent task starts instead (ADR-0155), as before.
 *
 * The web panel's Draft, Redraft and Send back, the redraft after the last required answer, and
 * MCP `start_epic_breakdown` / `reject_epic_breakdown` all come here, so they behave alike. No cap
 * of its own (ADR-0191): every draft is Andy's action; the gateway's per-turn caps and one chat
 * turn per project at a time still apply.
 */
export class EpicDraftService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly breakdowns: Pick<EpicBreakdownService, "prepareDirect" | "applyDirect">,
    private readonly brief: Pick<BriefService, "merged">,
    /** Null: no spend ledger or chat model in this deployment; drafts go to agent tasks. */
    private readonly chat: Pick<ChatService, "status" | "turn"> | null,
    private readonly runs: Pick<RunService, "requestEpicTask">,
    private readonly runStore: Pick<RunStore, "listForTicket">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Whether drafts run directly in this project now, or why not. */
  async status(projectId: string): Promise<EpicDraftStatus> {
    return this.chat
      ? this.chat.status(projectId, "epic-chat")
      : { on: false, reason: OFF_NO_GATEWAY };
  }

  /** Throws what `draft` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(projectId: string, epicRef: string, actor: EventActor): Promise<void> {
    requireCan(actor, "start_run", projectId);
    const project = await this.project(projectId);
    const { epic } = await this.breakdowns.prepareDirect(project, epicRef);
    await this.refuseInFlight(projectId, epic.id, epic.key);
  }

  /** Drafts (or redrafts) the epic's breakdown; `onEvent` gets reply text as it streams. */
  async draft(
    projectId: string,
    epicRef: string,
    actor: EventActor,
    onEvent: (event: ChatEvent) => void = () => {},
  ): Promise<EpicDraftResult> {
    requireCan(actor, "start_run", projectId);
    const project = await this.project(projectId);
    const status = await this.status(projectId);
    const chat = this.chat;
    if (!status.on || !chat) {
      return this.task(projectId, epicRef, actor, status.on ? OFF_NO_GATEWAY : status.reason);
    }
    const { epic, epicData } = await this.breakdowns.prepareDirect(project, epicRef);
    await this.refuseInFlight(projectId, epic.id, epic.key);
    // Read fresh each draft: the brief may have changed. No brief still drafts, from the epic.
    const brief = await this.brief.merged(projectId);
    const messages = epicChatMessages(epicData, "text" in brief ? brief.text : null);
    const message = messages.map((m) => m.content).join("\n");
    const turn = await chat.turn({
      projectId,
      step: "epic-chat",
      ticketId: epic.id,
      system: EPIC_CHAT_SYSTEM,
      messages,
      fetchHosts: [],
      maxOutputTokens: EPIC_CHAT_LIMITS.maxOutputTokens,
      maxFetches: 0,
      outputTool: PROPOSE_TICKETS_TOOL,
      onEvent,
    });
    if (turn.kind === "off") return this.task(projectId, epicRef, actor, turn.reason);
    if (turn.kind === "failed") return { kind: "failed", reason: turn.reason };
    if (turn.stop === "max_tokens") {
      return {
        kind: "failed",
        reason:
          "the draft was cut off at the output cap: split the epic or send it back asking for fewer tickets",
      };
    }
    const checked = epicChatProposal(turn.toolInput);
    if ("problem" in checked) return { kind: "failed", reason: checked.problem };
    try {
      const breakdown = await this.breakdowns.applyDirect(
        projectId,
        epic.id,
        checked.proposal,
        actor,
        turn.run.id,
        message,
      );
      return {
        kind: "done",
        breakdown,
        reply: turn.text.slice(0, EPIC_CHAT_LIMITS.reply),
      };
    } catch (err) {
      // The epic changed while Claude drafted (approved, sent back, another draft): say so.
      if (err instanceof DomainError) {
        return { kind: "failed", reason: `the draft wasn't stored: ${err.message}` };
      }
      throw err;
    }
  }

  /** Chat is off: a plan-epic agent task drafts instead. */
  private async task(
    projectId: string,
    epicRef: string,
    actor: EventActor,
    reason: string,
  ): Promise<EpicDraftResult> {
    const run = await this.runs.requestEpicTask(projectId, epicRef, actor);
    return { kind: "task", runId: run.id, reason };
  }

  /** One draft per epic at a time: an agent task or a direct turn already drafting it. */
  private async refuseInFlight(projectId: string, epicId: string, key: string): Promise<void> {
    const runs = await this.runStore.listForTicket(projectId, epicId);
    const drafting = runs.find(
      (r) => (r.step === "plan-epic" || r.step === "epic-chat") && isInFlight(r, this.now()),
    );
    if (drafting) {
      throw new DomainError("run_limit", `${key}'s tickets are already being drafted`);
    }
  }

  private async project(projectId: string): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}
