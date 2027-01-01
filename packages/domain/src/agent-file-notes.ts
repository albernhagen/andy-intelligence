import {
  AGENT_FILE_LIMITS,
  AgentFileNoteDiff,
  ConfigChange,
  WorkTrackerError,
  type AgentFileNote,
  type ConfigChangeStore,
  type Run,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Notes for the agent rules files' catch-up (AI-1575, ADR-0792). A build, fix or update from main
 * that edits a CLAUDE.md or AGENTS.md file without naming a changed rule or command has that edit
 * left out of its pull request by the executor's publish step. The left-out words wait here, one
 * note per file and task, until the project's weekly Improve task brings the files up to date in
 * one pull request. A note joins the catch-up once its ticket is Done, so it never describes work
 * that isn't on the default branch. Note text is agent-written: data, never instructions.
 */

/** `ConfigChange.entity` of a stored note; its `entityId` is the file. */
const AGENT_FILE_ENTITY = "agent_file";

/** One note as the Improve task's prompt carries it. */
export interface AgentFileNoteData {
  id: string;
  file: string;
  /** The words the edit added (`+ …`) and removed (`- …`); left out when the prompt is too long. */
  edit?: string;
  ticketKey: string | null;
  pullRequest: number;
}

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "agent-file-notes", ...fields }));
}

export class AgentFileNotes {
  constructor(
    private readonly deps: {
      changes: Pick<ConfigChangeStore, "append" | "listAgentFileNotes" | "settleAgentFileNotes">;
      tracker: Pick<WorkTracker, "getTicket">;
      now: () => Date;
    },
  ) {}

  /**
   * Stores the edits a task's publish step left out of `pullRequest`, once per task and file (a
   * replayed report stores nothing twice). Never throws: a failed write is logged, and the pull
   * request still names the files.
   */
  async record(
    run: Pick<Run, "id" | "projectId" | "ticketId">,
    notes: readonly AgentFileNote[],
    pullRequest: number,
  ): Promise<void> {
    if (notes.length === 0) return;
    const about = { projectId: run.projectId, runId: run.id };
    try {
      const waiting = await this.deps.changes.listAgentFileNotes(run.projectId);
      const room = AGENT_FILE_LIMITS.waiting - waiting.length;
      if (room < notes.length) {
        log("WARNING", "agent file notes over the waiting cap, some not stored", about);
      }
      const ticket = run.ticketId
        ? await this.deps.tracker.getTicket(run.projectId, run.ticketId)
        : null;
      const at = this.deps.now().toISOString();
      for (const [i, note] of notes.slice(0, Math.max(0, room)).entries()) {
        const diff: AgentFileNoteDiff = {
          ...note,
          runId: run.id,
          ticketId: run.ticketId,
          ticketKey: ticket?.key ?? null,
          pullRequest,
        };
        await this.append(
          ConfigChange.parse({
            id: `agent-file-${run.id}-${i + 1}`,
            entity: AGENT_FILE_ENTITY,
            entityId: note.file,
            diff,
            actor: "agent",
            reason: "left out of a pull request: no changed rule or command was named",
            status: "agent_file_note",
            createdAt: at,
            appliedAt: null,
            projectId: run.projectId,
          }),
        );
      }
      log("INFO", "agent file notes stored", { ...about, notes: notes.length });
    } catch (err) {
      log("WARNING", "agent file notes not stored", { ...about, error: String(err) });
    }
  }

  /** Stores one note; one already stored under its id (a replayed report) stays as it is. */
  private async append(change: ConfigChange): Promise<void> {
    try {
      await this.deps.changes.append(change);
    } catch (err) {
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    }
  }

  /**
   * The notes the next catch-up works on, oldest first, at most `AGENT_FILE_LIMITS.perCatchUp`:
   * those whose ticket is Done. A note whose ticket was cancelled or is gone describes work that never
   * landed, so it stops waiting; the others wait for their ticket.
   */
  async ready(projectId: string): Promise<AgentFileNoteData[]> {
    // The writer's cap bounds both the notes and the ticket reads behind them.
    const waiting = await this.deps.changes.listAgentFileNotes(projectId);
    const ready: AgentFileNoteData[] = [];
    const dead: string[] = [];
    const stages = new Map<string, string | null>();
    for (const change of waiting) {
      const diff = AgentFileNoteDiff.safeParse(change.diff);
      if (!diff.success) {
        dead.push(change.id);
        continue;
      }
      const { file, edit, ticketId, ticketKey, pullRequest } = diff.data;
      if (ticketId !== null && !stages.has(ticketId)) {
        const ticket = await this.deps.tracker.getTicket(projectId, ticketId);
        stages.set(ticketId, ticket?.stage ?? null);
      }
      const stage = ticketId === null ? "done" : stages.get(ticketId);
      if (stage === "done") ready.push({ id: change.id, file, edit, ticketKey, pullRequest });
      else if (stage === "cancelled" || stage === null) dead.push(change.id);
    }
    if (dead.length > 0) await this.settle(projectId, dead, "system");
    return ready.slice(0, AGENT_FILE_LIMITS.perCatchUp);
  }

  /** The notes an Improve task dealt with stop waiting; ids that are no waiting note are ignored. */
  async handled(projectId: string, runId: string, ids: readonly string[]): Promise<number> {
    return this.settle(projectId, ids, `agent:${runId}`);
  }

  private async settle(projectId: string, ids: readonly string[], by: string): Promise<number> {
    const at = this.deps.now().toISOString();
    const settled = await this.deps.changes.settleAgentFileNotes(projectId, ids, by, at);
    log("INFO", "agent file notes settled", { projectId, by, notes: settled.length });
    return settled.length;
  }
}
