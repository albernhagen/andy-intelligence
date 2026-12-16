import {
  DIGEST_NEXT_UP_MAX,
  notFound,
  type InFlightPr,
  type InFlightRun,
  type InFlightView,
  type PrWait,
  type PrWaits,
  type Project,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { MAX_PRS_WAITING_PER_PROJECT } from "./dispatch-caps";
import { MilestoneHolds, milestoneOrderOf, type MilestoneReader } from "./milestone-holds";
import { nextUp, type DispatchFactsReader } from "./next-up";
import { ProjectTickets } from "./ticket-snapshots";

/**
 * The In flight view (AI-902): everything moving in a project that isn't waiting on Andy. One
 * rule for Board → In flight and MCP `list_in_flight`. It composes reads that already exist:
 * agent tasks in flight (`RunService.inFlight`, ADR-0080), what each in-review PR waits on
 * (`PrWaitReader`, AI-549: its host reads are capped and cached there), and auto-build's dry run
 * over Ready (`nextUp`, AI-385). Reads only; starts nothing.
 */

/** The words for an agent task working on a PR, by step and status. */
const PR_TASK_WORDS: Partial<Record<Run["step"], Record<InFlightRun["status"], string>>> = {
  fix: { running: "fix running", queued: "fix queued" },
  sync: { running: "updating from main", queued: "update from main queued" },
};

/**
 * Each in-review PR with its row line: while a fix or an update from main runs on its ticket,
 * that task's words (with what it fixes), else what the PR waits on.
 */
export function inFlightPrs(
  waits: readonly PrWait[],
  tasks: readonly InFlightRun[],
  titles: ReadonlyMap<string, string>,
): InFlightPr[] {
  return waits.map((w) => {
    const run = tasks.find((t) => t.ticketKey === w.ticketKey && PR_TASK_WORDS[t.step]);
    const words = run ? PR_TASK_WORDS[run.step]?.[run.status] : undefined;
    const task = run ? { runId: run.runId, step: run.step, status: run.status } : null;
    // A fix says what it fixes when the PR's wait names it (checks failed, a review finding).
    const fixing =
      run?.step === "fix" && (w.kind === "checks_failed" || w.kind === "review_finding")
        ? ` (${w.text})`
        : "";
    return {
      ...w,
      ticketTitle: titles.get(w.ticketKey) ?? "",
      task,
      line: words ? `${words}${fixing}` : w.text,
    };
  });
}

/**
 * In-review tickets whose agent tasks one read loads for the PRs-waiting cap: twice the cap, so
 * the count reaches it unless most of them have no build PR (session PRs).
 */
export const IN_REVIEW_READS_MAX = 2 * MAX_PRS_WAITING_PER_PROJECT;

export class InFlightViewReader {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "listProjects" | "listQuestions" | "listTickets"
    >,
    private readonly runStore: Pick<RunStore, "listActive" | "listForTicket">,
    private readonly runs: { inFlight(projectId: string): Promise<InFlightRun[]> },
    private readonly prWaits: { read(projectId: string): Promise<PrWaits> },
    /** Null until dispatch is wired: the queue then lists no reasons past the ticket's own. */
    private readonly dispatch: Pick<DispatchFactsReader, "facts"> | null,
    private readonly milestones: MilestoneReader | null,
    private readonly tickets: Pick<ProjectTickets, "list"> = new ProjectTickets(tracker),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async read(projectId: string): Promise<InFlightView> {
    const projects = await this.tracker.listProjects();
    const project = projects.find((p) => p.id === projectId);
    if (!project) throw notFound("project", projectId);
    const [tasks, waits, tickets, active] = await Promise.all([
      this.runs.inFlight(projectId),
      this.prWaits.read(projectId),
      this.tickets.list(projectId),
      this.runStore.listActive(projectId),
    ]);
    const titles = new Map(tickets.map((t) => [t.key, t.title]));
    const queue = await this.queue(project, projects, tickets, active);
    return {
      tasks,
      prs: inFlightPrs(waits.waits, tasks, titles),
      prsTruncated: waits.truncated,
      ...queue,
    };
  }

  /**
   * Auto-build's dry run over Ready (the digest handover's): the agent tasks of the first
   * `DIGEST_NEXT_UP_MAX` Ready tickets (the build-run cap) and of up to `IN_REVIEW_READS_MAX`
   * in-review ones (the PRs-waiting cap) are read, and each milestone once.
   */
  private async queue(
    project: Project,
    projects: readonly Project[],
    tickets: readonly Ticket[],
    active: readonly Run[],
  ): Promise<Pick<InFlightView, "queue" | "queueTruncated" | "idle">> {
    const ready = tickets
      .filter((t) => t.stage === "ready" && t.type !== "epic" && !t.archived)
      .sort((a, b) => a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));
    if (!this.dispatch) {
      return { queue: [], queueTruncated: ready.length > 0, idle: null };
    }
    const first = ready.slice(0, DIGEST_NEXT_UP_MAX);
    // The PRs-waiting cap counts in-review tickets whose build opened a PR, so read theirs too,
    // capped (ADR-0191): past `IN_REVIEW_READS_MAX` the rest aren't counted.
    const inReview = tickets
      .filter((t) => t.stage === "ready_for_review" && !t.archived)
      .slice(0, IN_REVIEW_READS_MAX);
    const holds = new MilestoneHolds(
      this.milestones,
      project.id,
      milestoneOrderOf(project, this.tracker),
    );
    try {
      const [facts, questions, runs, reasons] = await Promise.all([
        this.dispatch.facts(project.id, { projects, active }),
        first.length > 0
          ? this.tracker.listQuestions({ projectId: project.id, status: "open" })
          : Promise.resolve([]),
        Promise.all(
          [...first, ...inReview].map(
            async (t) => [t.id, await this.runStore.listForTicket(project.id, t.id)] as const,
          ),
        ),
        Promise.all(first.map(async (t) => [t.id, await holds.reasonFor(t, tickets)] as const)),
      ]);
      const openQuestions = new Map<string, number>();
      for (const q of questions) {
        openQuestions.set(q.ticketId, (openQuestions.get(q.ticketId) ?? 0) + 1);
      }
      const next = nextUp({
        project,
        tickets,
        openQuestions,
        activeRuns: active,
        ticketRuns: new Map(runs),
        milestoneHolds: new Map(
          reasons.filter((r): r is readonly [string, string] => r[1] !== null),
        ),
        facts,
        now: this.now(),
      });
      return { queue: next.items, queueTruncated: next.truncated, idle: next.idle };
    } catch (err) {
      // Tasks and PRs still show; the queue says it couldn't be read.
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "in-flight view: queue unreadable",
          component: "in-flight-view",
          projectId: project.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { queue: [], queueTruncated: ready.length > 0, idle: null };
    }
  }
}
