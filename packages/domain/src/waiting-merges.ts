import {
  WAITING_MERGES_MAX,
  type CodeHost,
  type Project,
  type Run,
  type RunStore,
  type Ticket,
  type WaitingMerge,
  type MergeEvidence,
  type MergeWaitReason,
  type MergeQueueState,
  type WaitingMergeNote,
  type WaitingMergeQueue,
  type WaitingMerges,
  type WorkTracker,
} from "@andy/contracts";
import type { MergeQueue } from "./merge-queue";
import { FLAGGED_REASONS } from "./gate";
import { mergeHoldFor, readyForAndysMerge } from "./merge-hold-flags";
import { ANDYS_MERGE_REASONS, type MergeVerdict } from "./merge-verdict";
import { protectedFileList } from "./protected-file-list";
import type { MergeEvidenceReader } from "./pr-evidence";
import { parseReleaseNote } from "./release-note";
import { SYNC_WAIT_WORDS } from "./status-line";
import { isInFlight } from "./dispatch-caps";
import { ProjectTickets } from "./ticket-snapshots";

/**
 * "Waiting for your merge" (AI-218, ADR-0124): clean PRs the merge mode leaves for Andy, read
 * from what the gate already records on each build's agent task (`mergeVerdict`,
 * `verdictReasons`). A PR is listed only when Andy's merge is all that stands in its way: every
 * reason is one below. A merged or closed PR drops out (its agent task gets an outcome, and a
 * merge moves the ticket to Done).
 *
 * AI-1578: a listed PR that starts to conflict with main stays listed as being updated
 * (`updatingSince`) until the gate finds it ready again on a new head.
 */

/** How long a PR's release note is reused before the description is read again. */
const NOTE_TTL_MS = 5 * 60_000;
/** Notes kept per instance; the oldest go first. */
const NOTE_CACHE_MAX = 200;
/** How long a PR's evidence (AI-548) is reused: short, so a check finishing shows soon. */
const EVIDENCE_TTL_MS = 60_000;

/**
 * Why the run's PR is Andy's alone to merge, or null when something else holds it. AI-872: a PR
 * the gate holds only for reasons Andy settles by merging it himself (a protected path, a spike
 * outside docs/, no verification output: `readyForAndysMerge`) carries `gate_not_clean`, which
 * counts as his too; a check, conflict, finding or red main still holds it.
 */
export function andysMergeReasons(
  run: Pick<Run, "outcome" | "mergeVerdict" | "verdictReasons" | "gateReasons">,
): MergeWaitReason[] | null {
  if (run.outcome !== null || run.mergeVerdict !== "wait") return null;
  const reasons = run.verdictReasons;
  const his = (r: MergeWaitReason) =>
    ANDYS_MERGE_REASONS.includes(r) ||
    (r === "gate_not_clean" && readyForAndysMerge(run.gateReasons, reasons));
  if (reasons.length === 0 || !reasons.every(his)) return null;
  return reasons;
}

/**
 * AI-1578: what the gate's new verdict does to the build's `updatingSince`: a PR that waited for
 * Andy's merge and now conflicts starts being updated; one ready for his merge (no conflict, checks
 * and both reviews passed) is done. Anything else, such as checks running on the new head, keeps it.
 */
export function updatingPatch(
  run: Pick<Run, "outcome" | "mergeVerdict" | "verdictReasons" | "gateReasons" | "updatingSince">,
  gateReasons: Run["gateReasons"],
  verdict: Pick<MergeVerdict, "verdict" | "reasons">,
  now: Date,
): { updatingSince?: string | null } {
  const next = { mergeVerdict: verdict.verdict, verdictReasons: verdict.reasons, gateReasons };
  if (andysMergeReasons({ outcome: run.outcome, ...next })) {
    return run.updatingSince ? { updatingSince: null } : {};
  }
  const began =
    !run.updatingSince &&
    verdict.reasons.includes("conflicts_with_default_branch") &&
    andysMergeReasons(run) !== null;
  return began ? { updatingSince: now.toISOString() } : {};
}

/** Why a PR being updated is still Andy's to merge; null when nothing makes it his any more. */
function andysReasonsWhileUpdating(
  run: Pick<Run, "outcome" | "verdictReasons" | "gateReasons" | "updatingSince">,
): MergeWaitReason[] | null {
  if (run.outcome !== null || !run.updatingSince) return null;
  const his = run.verdictReasons.filter((r) => ANDYS_MERGE_REASONS.includes(r));
  if (his.length > 0) return his;
  const held = run.gateReasons.some((r) => (FLAGGED_REASONS as readonly string[]).includes(r));
  return held ? ["gate_not_clean"] : null;
}

/**
 * The tickets the To merge list reads, in its order: in review, not archived, ranked, and only
 * the first `WAITING_MERGES_MAX` (`checked`). AI-872: the Needs-you inbox hides a `merge_hold`
 * flag only for a ticket in `checked`, so a held PR past the cap stays in Needs-you.
 */
export function toMergeCandidates<T extends Pick<Ticket, "stage" | "archived" | "rank" | "key">>(
  tickets: readonly T[],
): { inReview: T[]; checked: T[] } {
  // Only tickets in review can have a PR waiting; the board's order is the merge order.
  const inReview = tickets
    .filter((t) => t.stage === "ready_for_review" && !t.archived)
    .sort((a, b) => a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));
  return { inReview, checked: inReview.slice(0, WAITING_MERGES_MAX) };
}

type PrRun = Run & { links: { pullRequest: string } };

/** The ticket's latest build run with a PR. Newest first: only the latest PR from a build counts. */
const latestPrRun = (runs: readonly Run[]) =>
  (runs.find((r) => r.step === "build" && r.links.pullRequest) as PrRun | undefined) ?? null;

/** The ticket's latest PR from a build, when the gate left it for Andy alone; else null. */
export function waitingRun(runs: readonly Run[]): PrRun | null {
  const latest = latestPrRun(runs);
  return latest && andysMergeReasons(latest) ? latest : null;
}

/** `owner/repo` and the number from a PR URL (`https://host/owner/repo/pull/<n>`). */
export function pullRequestRef(url: string): { repo: string; number: number } | null {
  const m = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d{1,9})$/.exec(url);
  return m ? { repo: m[1]!, number: Number(m[2]) } : null;
}

/** The system flag that asks Andy about the ticket, in its own words; a `merge_hold` asks nothing now. */
function flagNote(ticket: Ticket, run: PrRun): string | null {
  const why = ticket.needsYouReason;
  if (!ticket.needsAttention || why?.kind !== "system") return null;
  const number = pullRequestRef(run.links.pullRequest)?.number ?? 0;
  return mergeHoldFor(ticket, number) ? null : why.note;
}

export class WaitingMergesReader {
  private readonly notes = new Map<string, { at: number; note: WaitingMergeNote | null }>();
  private readonly evidence = new Map<string, { at: number; evidence: Promise<MergeEvidence> }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects" | "listTickets">,
    private readonly runs: Pick<RunStore, "listForTicket">,
    /** Reads PR descriptions for their release notes; null: listed without a note. */
    private readonly host: Pick<CodeHost, "getPullRequestDetails"> | null,
    /** Tickets through the snapshot (AI-317), so an unchanged project costs one counter read. */
    private readonly tickets: Pick<ProjectTickets, "list"> = new ProjectTickets(tracker),
    private readonly now: () => Date = () => new Date(),
    /** Each repo's merge queue (AI-388), to show a PR's place; null: not shown. */
    private readonly queues: Pick<MergeQueue, "state"> | null = null,
    /** Reads each PR's checks, reviews, diff and coverage (AI-548); null: not shown. */
    private readonly evidenceReader: Pick<MergeEvidenceReader, "read"> | null = null,
  ) {}

  /** Every project's PRs waiting for Andy's merge, or one project's. */
  async read(projectId?: string): Promise<WaitingMerges> {
    const projects = (await this.tracker.listProjects()).filter(
      (p) => !projectId || p.id === projectId,
    );
    const lists = await Promise.all(projects.map((p) => this.tickets.list(p.id)));
    const { inReview, checked } = toMergeCandidates(lists.flat());
    // One queue read per repo per call, however many of its PRs are listed.
    const queues = new Map<string, Promise<MergeQueueState | null>>();
    const byId = new Map(projects.map((p) => [p.id, p]));
    const found = await Promise.all(
      checked.map(async (t) => {
        const project = byId.get(t.projectId);
        return project ? this.waitingFor(project, t, queues) : null;
      }),
    );
    return {
      merges: found.filter((m): m is WaitingMerge => m !== null),
      truncated: inReview.length > WAITING_MERGES_MAX,
    };
  }

  private async waitingFor(
    project: Project,
    ticket: Ticket,
    queues: Map<string, Promise<MergeQueueState | null>>,
  ): Promise<WaitingMerge | null> {
    // AI-957: build runs only; review, verify, sync and fix runs were most of the inbox's reads.
    const run = latestPrRun(await this.runs.listForTicket(ticket.projectId, ticket.id, "build"));
    const reasons = run && (andysMergeReasons(run) ?? andysReasonsWhileUpdating(run));
    if (!run || !reasons) return null;
    const url = run.links.pullRequest;
    const ref = pullRequestRef(url);
    if (!ref) return null;
    // AI-1439, AI-1484: moved findings and a refused merge, from the run already loaded.
    const evidence = await this.evidenceFor(ticket, url, ref, run.prFix);
    // AI-1578: the host's own answer counts too, for a conflict no update tick has recorded yet.
    const updating = !!run.updatingSince || evidence?.conflicts === true;
    const stopped = updating ? await this.stoppedWhy(project, ticket, run, evidence) : null;
    return {
      projectId: ticket.projectId,
      ticketKey: ticket.key,
      ticketTitle: ticket.title,
      prNumber: ref.number,
      prUrl: url,
      mergeMode: run.mergeMode,
      state: updating ? "updating" : "ready",
      ...(stopped ? { updateStopped: stopped.slice(0, 500) } : {}),
      reasons,
      note: await this.noteFor(url, ref),
      queue: await this.queuedAt(ref, queues),
      evidence,
      protectedFiles: run.protectedFiles,
      protectedAsk: protectedFileList(run.protectedFiles),
    };
  }

  /**
   * AI-1578: why the update of a PR being updated doesn't go on, else null: its update from main
   * stopped on this head and no task works on the ticket, it reached the daily cap, the ticket
   * already asks Andy (its fixes ran out, say), or the project starts no update.
   */
  private async stoppedWhy(
    project: Project,
    ticket: Ticket,
    run: PrRun,
    evidence: MergeEvidence | null,
  ): Promise<string | null> {
    const sync = run.prSync;
    const head = evidence?.headSha ?? null;
    if (sync?.stoppedHeadSha && (head === null || head === sync.stoppedHeadSha)) {
      if (!(await this.atWork(ticket)))
        return `The update from main stopped: ${sync.stoppedReason ?? ""}`;
    }
    if (sync?.waiting === "daily_cap") {
      return `The update from main waits: ${SYNC_WAIT_WORDS.daily_cap}`;
    }
    return flagNote(ticket, run) ?? (await this.projectHold(project, ticket, evidence));
  }

  /**
   * AI-1578: builds off or a paused project starts no update, so a head that may still conflict
   * waits for one unless a task already works on the ticket. Read from the project: `prSync` may
   * not say so. A head without a conflict only waits for its checks and reviews.
   */
  private async projectHold(
    project: Project,
    ticket: Ticket,
    evidence: MergeEvidence | null,
  ): Promise<string | null> {
    const why = !project.buildEnabled ? "builds_off" : project.paused ? "paused" : null;
    if (!why || evidence?.conflicts === false || (await this.atWork(ticket))) return null;
    return `The update from main waits: ${SYNC_WAIT_WORDS[why]}`;
  }

  /** Whether any agent task of the ticket is in flight. */
  private async atWork(ticket: Ticket): Promise<boolean> {
    const all = await this.runs.listForTicket(ticket.projectId, ticket.id);
    return all.some((r) => isInFlight(r, this.now()));
  }

  /**
   * The PR's evidence, read at most once per `EVIDENCE_TTL_MS` per PR. The read in flight is
   * cached too, so concurrent reads of the inbox share one set of code host calls.
   */
  private async evidenceFor(
    ticket: Ticket,
    url: string,
    ref: { repo: string; number: number },
    prFix: Run["prFix"],
  ): Promise<MergeEvidence | null> {
    if (!this.evidenceReader) return null;
    const at = this.now().getTime();
    // The ticket's risk is read fresh; only the code host's part is cached.
    const risk = ticket.risk ? { level: ticket.risk, reason: ticket.riskReason ?? null } : null;
    let cached = this.evidence.get(url);
    if (!cached || at - cached.at >= EVIDENCE_TTL_MS) {
      const read = this.evidenceReader.read(
        ticket,
        { ...ref, url },
        prFix?.deferral ?? null,
        prFix?.scanRefusal ?? null,
      );
      cached = { at, evidence: read };
      this.evidence.delete(url);
      this.evidence.set(url, cached);
      const oldest = this.evidence.keys().next().value;
      if (this.evidence.size > NOTE_CACHE_MAX && oldest !== undefined) this.evidence.delete(oldest);
      // A failed read isn't kept: the next one tries again.
      const entry = cached;
      read.catch(() => {
        if (this.evidence.get(url) === entry) this.evidence.delete(url);
      });
    }
    return { ...(await cached.evidence), risk };
  }

  /** The PR's place in its repo's merge queue; null when not queued or the read failed. */
  private async queuedAt(
    ref: { repo: string; number: number },
    queues: Map<string, Promise<MergeQueueState | null>>,
  ): Promise<WaitingMergeQueue | null> {
    if (!this.queues) return null;
    const key = ref.repo.toLowerCase();
    let read = queues.get(key);
    if (!read) {
      read = this.queues.state(key).catch((err: unknown) => {
        console.error(
          JSON.stringify({
            severity: "WARNING",
            message: "waiting merge: merge queue read failed",
            repo: key,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return null;
      });
      queues.set(key, read);
    }
    const q = await read;
    const at = q?.entries.findIndex((e) => e.number === ref.number) ?? -1;
    if (!q || at < 0) return null;
    return { position: at + 1, note: q.entries[at]!.lastNote };
  }

  /** The PR's release note, read at most once per `NOTE_TTL_MS` per PR. */
  private async noteFor(
    url: string,
    ref: { repo: string; number: number },
  ): Promise<WaitingMergeNote | null> {
    if (!this.host) return null;
    const at = this.now().getTime();
    const cached = this.notes.get(url);
    if (cached && at - cached.at < NOTE_TTL_MS) return cached.note;
    let note: WaitingMergeNote | null;
    try {
      const details = await this.host.getPullRequestDetails(ref.repo, ref.number);
      const parsed = details ? parseReleaseNote(details.body).note : null;
      const cut = (s: string | null | undefined) => (s ? s.slice(0, 500) : null);
      note = parsed
        ? {
            whatChanged: cut(parsed.whatChanged),
            howItWorks: cut(parsed.howItWorks),
            needsYou: cut(parsed.needsYou),
          }
        : null;
    } catch (err) {
      // Listed without its note; the next read tries again.
      console.error(
        JSON.stringify({
          severity: "WARNING",
          message: "waiting merge: release note read failed",
          pr: url,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
    this.notes.delete(url);
    this.notes.set(url, { at, note });
    if (this.notes.size > NOTE_CACHE_MAX) this.notes.delete(this.notes.keys().next().value!);
    return note;
  }
}
