import {
  DIGEST_NEXT_UP_MAX,
  notFound,
  type FileLease,
  type InFlightLease,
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
import { leaseBlocks } from "./file-leases";
import { MilestoneHolds, milestoneOrderOf, type MilestoneReader } from "./milestone-holds";
import { nextUp, type DispatchFactsReader } from "./next-up";
import { ProjectTickets } from "./ticket-snapshots";
import { WAITING_FOR_RUNNER, waitsForRunner } from "./watchdog";
import { stepNoun } from "./workflow-ticket";

/**
 * The In flight view (AI-902): everything moving in a project that isn't waiting on Andy. One
 * rule for Board → In flight and MCP `list_in_flight`. It composes reads that already exist:
 * agent tasks in flight (`RunService.inFlight`, ADR-0080), what each in-review PR waits on
 * (`PrWaitReader`, AI-549: its host reads are capped and cached there), auto-build's dry run
 * over Ready (`nextUp`, AI-385), and the file leases dispatch checks (AI-1002). Reads only;
 * starts nothing.
 */

/** The held leases with their tickets' titles, as In flight lists them (AI-1002). */
export function inFlightLeases(
  leases: readonly FileLease[],
  titles: ReadonlyMap<string, string>,
): InFlightLease[] {
  return leases.map((l) => ({
    ticketKey: l.ticketKey,
    ticketTitle: titles.get(l.ticketKey) ?? "",
    paths: [...l.paths],
    takenAt: l.takenAt,
    blocks: leaseBlocks(l),
  }));
}

/** The words for an agent task working on a PR, by step and status. */
const PR_TASK_WORDS: Partial<Record<Run["step"], Record<InFlightRun["status"], string>>> = {
  fix: { running: "fix running", queued: "fix queued" },
  sync: { running: "updating from main", queued: "update from main queued" },
};

function prTaskWords(run: InFlightRun): string | undefined {
  // AI-1495: queued on GitHub, so nothing works on the PR yet.
  if (waitsForRunner(run)) return `${stepNoun(run.step)} ${WAITING_FOR_RUNNER}`;
  return PR_TASK_WORDS[run.step]?.[run.status];
}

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
    const words = run ? prTaskWords(run) : undefined;
    const status = run && waitsForRunner(run) ? "queued" : run?.status;
    const task = run && status ? { runId: run.runId, step: run.step, status } : null;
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
 * In-review tickets whose agent tasks one read loads for the open-PR cap: the cap plus room for
 * PRs not judged yet that turn out not to count (AI-1491). Those that may count are read first
 * (`capReadRank`), so the count reaches the cap whenever it should.
 */
export const IN_REVIEW_READS_MAX = MAX_PRS_WAITING_PER_PROJECT + 10;

/**
 * Read order for the open-PR cap: a PR the gate left for Andy first, then one not judged yet
 * (agent PRs the gate hasn't reached, and session PRs), then the rest, which never count.
 */
function capReadRank(waits: readonly PrWait[], ticketKey: string): number {
  const kind = waits.find((w) => w.ticketKey === ticketKey)?.kind;
  if (kind === "your_merge") return 0;
  if (kind === "not_judged" || kind === undefined) return 1;
  return 2;
}

export class InFlightViewReader {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "listProjects" | "listQuestions" | "listTickets"
    >,
    private readonly runStore: Pick<RunStore, "listActive" | "listForTicket">,
    private readonly runs: {
      inFlight(projectId: string): Promise<InFlightRun[]>;
      /** AI-847: the project's live file leases; absent: none are read. */
      heldLeases?(projectId: string): Promise<FileLease[]>;
    },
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
    const [tasks, waits, tickets, active, leases] = await Promise.all([
      this.runs.inFlight(projectId),
      this.prWaits.read(projectId),
      this.tickets.list(projectId),
      this.runStore.listActive(projectId),
      this.leases(projectId),
    ]);
    const titles = new Map(tickets.map((t) => [t.key, t.title]));
    const queue = await this.queue(project, projects, tickets, active, {
      leases,
      waits: waits.waits,
    });
    return {
      tasks,
      prs: inFlightPrs(waits.waits, tasks, titles),
      prsTruncated: waits.truncated,
      ...queue,
      leases: inFlightLeases(leases ?? [], titles),
    };
  }

  /** The held leases; null when they couldn't be read (the queue then says so). */
  private async leases(projectId: string): Promise<FileLease[] | null> {
    if (!this.runs.heldLeases) return [];
    try {
      return await this.runs.heldLeases(projectId);
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "in-flight view: file leases unreadable",
          component: "in-flight-view",
          projectId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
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
    held: { leases: readonly FileLease[] | null; waits: readonly PrWait[] },
  ): Promise<Pick<InFlightView, "queue" | "queueTruncated" | "idle" | "idleCap">> {
    const ready = tickets
      .filter((t) => t.stage === "ready" && t.type !== "epic" && !t.archived)
      .sort((a, b) => a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));
    const { leases, waits } = held;
    // Without the leases the dry run could say "starts now" for a ticket dispatch skips.
    if (!this.dispatch || leases === null) {
      return { queue: [], queueTruncated: ready.length > 0, idle: null, idleCap: null };
    }
    const first = ready.slice(0, DIGEST_NEXT_UP_MAX);
    // The open-PR cap counts in-review agent PRs waiting on Andy or the gate (ADR-0461), so read
    // theirs too, capped (ADR-0191). Those the PR waits say may count are read first, so the cap
    // is reached within the reads whenever the dispatcher, which reads them all, reaches it.
    const inReview = tickets
      .filter((t) => t.stage === "ready_for_review" && !t.archived)
      .map((t, i) => ({ t, i, rank: capReadRank(waits, t.key) }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .slice(0, IN_REVIEW_READS_MAX)
      .map(({ t }) => t);
    const holds = new MilestoneHolds(
      this.milestones,
      project.id,
      milestoneOrderOf(project, this.tracker),
    );
    try {
      const [facts, questions, runs, reasons] = await Promise.all([
        this.dispatch.facts(project.id, { projects, active, leases }),
        first.length > 0
          ? this.tracker.listQuestions({ projectId: project.id, status: "open" })
          : Promise.resolve([]),
        Promise.all(
          [
            ...first.map((t) => ({ t, step: undefined })),
            // The cap reads only builds (`capWaitOf`).
            ...inReview.map((t) => ({ t, step: "build" as const })),
          ].map(
            async ({ t, step }) =>
              [t.id, await this.runStore.listForTicket(project.id, t.id, step)] as const,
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
      return {
        queue: next.items,
        queueTruncated: next.truncated,
        idle: next.idle,
        idleCap: next.idleCap,
      };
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
      return { queue: [], queueTruncated: ready.length > 0, idle: null, idleCap: null };
    }
  }
}
