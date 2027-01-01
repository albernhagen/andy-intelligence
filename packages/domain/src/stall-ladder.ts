import {
  LADDER_STEPS,
  ladderOf,
  type CodeHost,
  type HeadCheck,
  type LadderOutcome,
  type LadderRung,
  type LadderStep,
  type Project,
  type PullRequest,
  type RunStore,
  type Stall,
  type StallLadder as Ladder,
  type StallStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import type { CiFixRuns } from "./ci-fix-runs";
import { failedRequiredChecks } from "./failed-required-checks";
import type { FileLeases } from "./file-leases";
import type { FreshBuilds } from "./fresh-builds";
import type { MainRedHold } from "./main-red-hold";
import { AUTOPILOT_ACTOR } from "./permissions";

/**
 * The repair ladder (AI-1065): before a stalled PR is raised to Andy, the platform tries its own
 * repairs, each at most once per stall, in this order (`LADDER_STEPS`):
 *
 * 1. `update_from_main`: a PR whose required checks failed takes main in (`CodeHost.updateBranch`),
 *    when main's tip passes every check that failed on the PR and the PR lacks that tip.
 * 2. `fix`: a fix task on the agent PR (`CiFixRuns.fixStalled`, under the fix caps, ADR-0178).
 * 3. `fresh_build`: the PR closes and one build starts from main (AI-866's fresh build, once per
 *    ticket; only a PR whose required checks failed, with no commits besides the App's).
 * 4. `release_lease`: its file lease is dropped, so the tickets held behind it can build.
 *
 * The stall is AI-987's stall record: one detector. The ladder takes only stalls with an open PR
 * the hourly open PR pass found (`open-pr-pass.ts`, which runs it after its own steps, so a red
 * main or the GitHub limit guard holds it too). A ticket that blocks others while in review comes
 * first, then the most blocked tickets, then the oldest stall. A stall whose ticket has a task
 * running, or waits in Needs-you, is skipped; while its checks still run, it waits for the next
 * hour.
 *
 * Each step is claimed on the stall record by a compare-and-set (`StallStore.writeLadder`) before
 * it runs, so two instances never run the same step. A step that didn't fit or failed is recorded
 * with why, and the next step runs in the same pass; a step that started something ends the
 * stall's turn until the next hour. When work restarts (a task starts, the PR merges), the stall
 * check closes the stall; if it stalls again, its ladder starts empty. Until every step has run,
 * the stall repair (AI-988) raises nothing for it; then it flags or files as before. The hold is
 * bounded: a stall with no step recorded for `LADDER_HOLD_MS` goes to the stall repair anyway.
 * While the 90% quota stop holds a red PR's `fresh_build`, each pass records the hold instead
 * (`heldAt`), so the stall repair stays off it until the rebuild can run (AI-1502).
 *
 * Caps (ADR-0191): at most `LADDER_STARTS_HOURLY_CAP` steps that start something (steps 1 to 3)
 * per project per hour, counted from the open and recently closed stall records; at the cap nothing more starts,
 * and the next hour resumes at the same step. At most `LADDER_MAX_STALLS` stalls per project per
 * pass, found by reading at most `LADDER_MAX_READS`.
 */

/** Every ladder step has run on this stall: the stall repair (AI-988) may act on it again. */
export const ladderDone = (stall: Pick<Stall, "ladder" | "firstSeenAt">): boolean =>
  (ladderOf(stall)?.rungs.length ?? 0) >= LADDER_STEPS.length;

/**
 * How long the ladder holds a stall back from the stall repair without recording a step. A stall
 * the ladder can't reach (its checks never settle, its PR isn't in the pass) is raised after it.
 */
export const LADDER_HOLD_MS = 6 * 3_600_000;

/**
 * Whether the ladder still holds this stall back from the stall repair (AI-988): not every step
 * has run, and a step or a quota hold was recorded (or the stall was first seen) within
 * `LADDER_HOLD_MS`.
 */
export function ladderHolds(stall: Pick<Stall, "ladder" | "firstSeenAt">, now: Date): boolean {
  if (ladderDone(stall)) return false;
  const ladder = ladderOf(stall);
  const last = ladder?.heldAt ?? ladder?.rungs.at(-1)?.at ?? stall.firstSeenAt;
  return now.getTime() - Date.parse(last) < LADDER_HOLD_MS;
}

/** Steps that start something (steps 1 to 3) per project per hour (ADR-0191). */
export const LADDER_STARTS_HOURLY_CAP = 2;
/** Stalls one project's ladder works per pass (ADR-0191). */
export const LADDER_MAX_STALLS = 3;
/**
 * Stalls it reads to find them: one it can't work (its ticket is in Needs-you, its checks still
 * run) takes no place from the next (AI-1502).
 */
export const LADDER_MAX_READS = 9;

const HOUR_MS = 3_600_000;
const PASSED = new Set(["success"]);

/** Steps that spend: they count toward the hourly cap. */
const spends = (step: LadderStep) => step !== "release_lease";

export interface StallLadderDeps {
  stalls: Pick<StallStore, "listOpen" | "listClosedSince" | "writeLadder">;
  tracker: Pick<WorkTracker, "getTicket">;
  runStore: Pick<RunStore, "listActive" | "listForTicket">;
  host: Pick<
    CodeHost,
    "listRequiredChecks" | "listHeadChecks" | "branchSha" | "headContains" | "updateBranch"
  >;
  fixer: Pick<CiFixRuns, "fixStalled">;
  freshBuilds: Pick<FreshBuilds, "request">;
  leases: Pick<FileLeases, "release">;
  /** AI-1502: whether quota holds new builds; a red PR then stays open until one can start. */
  buildsHeld?: (projectId: string) => Promise<boolean>;
  /** AI-1566: the PR fails only what main fails too (`MainRedHold`): main's fix moves it. */
  waitsOnMain?: MainRedHold["waitsOnMain"];
  now: () => Date;
}

/** One step the ladder recorded in a pass. */
export interface LadderResult {
  ticket: string;
  step: LadderStep;
  outcome: LadderOutcome;
  note: string;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "stall-ladder", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** The order stalls are tried in: a ticket blocking others in review first (AI-1065). */
export function ladderOrder(stalls: readonly Stall[]): Stall[] {
  const blocksInReview = (s: Stall) => s.stage === "ready_for_review" && s.blocked.length > 0;
  return [...stalls].sort(
    (a, b) =>
      Number(blocksInReview(b)) - Number(blocksInReview(a)) ||
      b.blocked.length - a.blocked.length ||
      a.firstSeenAt.localeCompare(b.firstSeenAt),
  );
}

/**
 * Steps that started something within the hour before `now`, over the given records (open and
 * recently closed). Every stored ladder counts, also one from an earlier stall of a reopened
 * record, since a step that starts work closes its stall.
 */
export function startsInHour(stalls: readonly Stall[], now: Date): number {
  const since = now.getTime() - HOUR_MS;
  const byTicket = new Map(stalls.map((s) => [s.ticketId, s]));
  return [...byTicket.values()]
    .flatMap((s) => s.ladder?.rungs ?? [])
    .filter((r) => r.outcome === "started" && spends(r.step) && Date.parse(r.at) > since).length;
}

/**
 * Whether main fixed the PR's failing checks: each failed check passed on main's tip. Empty
 * `failed` is never fixed (nothing to fix).
 */
export function mainFixed(failed: readonly HeadCheck[], mainChecks: readonly HeadCheck[]): boolean {
  return (
    failed.length > 0 &&
    failed.every((f) =>
      mainChecks.some(
        (c) => c.name === f.name && c.status === "completed" && PASSED.has(c.conclusion ?? ""),
      ),
    )
  );
}

type Done = { outcome: LadderOutcome; note: string };

/** A stall the ladder works this hour: its ticket, its open PR and the checks failed on it. */
interface Target {
  project: Project;
  repo: string;
  stall: Stall;
  ticket: Ticket;
  pr: PullRequest;
  failed: readonly HeadCheck[];
}

export class StallLadder {
  constructor(private readonly deps: StallLadderDeps) {}

  /**
   * Runs the ladder on the project's stalled PRs. `prs`: the open PRs the pass found, by ticket
   * key; `may`: false once the pass is out of time or GitHub calls run low. Never throws.
   */
  async project(
    project: Project,
    repo: string,
    prs: ReadonlyMap<string, PullRequest>,
    may: () => boolean,
  ): Promise<LadderResult[]> {
    const done: LadderResult[] = [];
    let open: Stall[];
    let closed: Stall[];
    let busy: Set<string>;
    let held: Stall[];
    try {
      const hourAgo = new Date(this.deps.now().getTime() - HOUR_MS).toISOString();
      const [stalls, recent, active] = await Promise.all([
        this.deps.stalls.listOpen(project.id),
        this.deps.stalls.listClosedSince(project.id, hourAgo),
        this.deps.runStore.listActive(project.id),
      ]);
      open = stalls;
      closed = recent;
      busy = new Set(active.flatMap((r) => (r.ticketId ? [r.ticketId] : [])));
      held = await this.renewHolds(project, open, prs);
    } catch (err) {
      log("ERROR", "stall ladder read failed", { projectId: project.id, error: errorText(err) });
      return done;
    }
    let starts = startsInHour([...closed, ...open], this.deps.now());
    // Held stalls take only the places left over, for a fresh look at their checks.
    const waits = new Set(held.map((s) => s.ticketId));
    const free = ladderOrder(open.filter((s) => !waits.has(s.ticketId)));
    const due = [...free, ...held]
      .filter((s) => s.prNumber !== null && !ladderDone(s) && !busy.has(s.ticketId))
      .flatMap((stall) => {
        const pr = prs.get(stall.ticketKey);
        return pr && pr.number === stall.prNumber ? [{ stall, pr }] : [];
      });
    let worked = 0;
    for (const { stall, pr } of due.slice(0, LADDER_MAX_READS)) {
      if (worked >= LADDER_MAX_STALLS) break;
      if (starts >= LADDER_STARTS_HOURLY_CAP) {
        log("INFO", "stall ladder capped", {
          projectId: project.id,
          cap: LADDER_STARTS_HOURLY_CAP,
        });
        break;
      }
      if (!may()) break;
      try {
        const target = await this.target(project, repo, stall, pr);
        if (target) worked++;
        const turn = target
          ? await this.climb(target, () => (may() ? LADDER_STARTS_HOURLY_CAP - starts : 0))
          : [];
        for (const r of turn) {
          if (r.outcome === "started" && spends(r.step)) starts++;
          done.push(r);
          log("INFO", "stall ladder step", { projectId: project.id, ...r });
        }
      } catch (err) {
        log("ERROR", "stall ladder failed", {
          projectId: project.id,
          ticket: stall.ticketKey,
          error: errorText(err),
        });
      }
    }
    return done;
  }

  /**
   * The stall's ticket and its PR's failed checks, or null when the ladder leaves it this hour:
   * the ticket is gone, closed or in Needs-you, its checks still run (their result may move it), or
   * it waits for main's own fix (AI-1566).
   */
  private async target(
    project: Project,
    repo: string,
    stall: Stall,
    pr: PullRequest,
  ): Promise<Target | null> {
    const ticket = await this.deps.tracker.getTicket(project.id, stall.ticketId);
    if (!ticket || ticket.archived || ticket.needsAttention) return null;
    if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
    const required = await this.deps.host.listRequiredChecks(repo, pr.baseRef);
    const checks = await this.deps.host.listHeadChecks(repo, pr.headSha);
    // AI-1484: a merge refused over code scanning alerts counts as that tool's failure.
    const builds = await this.deps.runStore.listForTicket(project.id, ticket.id, "build");
    const refusal = builds.find((b) => b.links.pullRequest === pr.url)?.prFix?.scanRefusal;
    const head = { headSha: pr.headSha, refusal };
    const looked = failedRequiredChecks(required, checks, this.deps.now(), head);
    if (!looked.settled) return null;
    if (looked.failed.length > 0 && (await this.deps.waitsOnMain?.(project, ticket, pr.number))) {
      return null;
    }
    return { project, repo, stall, ticket, pr, failed: looked.failed };
  }

  /**
   * One stall's turn: its next steps, from the first not run, until one starts something, the
   * cap is reached (`room` is 0) or another instance took the step. Each recorded step is returned.
   */
  private async climb(t: Target, room: () => number): Promise<LadderResult[]> {
    const out: LadderResult[] = [];
    let current: Ladder | null = ladderOf(t.stall);
    for (;;) {
      const step = LADDER_STEPS[current?.rungs.length ?? 0];
      if (!step || (spends(step) && room() <= 0)) return out;
      // Left unclaimed, so a later pass runs it once builds start again.
      if (step === "fresh_build" && current && (await this.rebuildHeld(t))) {
        const held = { ...current, heldAt: this.deps.now().toISOString() };
        await this.deps.stalls.writeLadder(t.project.id, t.ticket.id, current, held);
        return out;
      }
      const { result, next } = await this.once(t, current, step);
      if (result) out.push({ ticket: t.stall.ticketKey, step, ...result });
      // Taken elsewhere, the stall closed, or something started: this stall's turn ends.
      if (!result || !next || result.outcome === "started") return out;
      current = next;
    }
  }

  /**
   * Renews the hold of every stall whose rebuild an earlier pass found held, while quota still
   * holds new builds and its PR is still in the pass, and returns them renewed. They start at
   * another one each hour, so every held PR's checks are read again in turn: one that went green
   * moves on. Empty once builds may start, so the pass works them in their usual order.
   */
  private async renewHolds(
    project: Project,
    open: readonly Stall[],
    prs: ReadonlyMap<string, PullRequest>,
  ): Promise<Stall[]> {
    const held = ladderOrder(open).flatMap((stall) => {
      const ladder = ladderOf(stall);
      const current = prs.get(stall.ticketKey)?.number === stall.prNumber;
      return ladder?.heldAt && current ? [{ stall, ladder }] : [];
    });
    if (held.length === 0 || !(await this.deps.buildsHeld?.(project.id))) return [];
    const now = this.deps.now();
    const renewed: Stall[] = [];
    for (const { stall, ladder } of held) {
      const next = { ...ladder, heldAt: now.toISOString() };
      await this.deps.stalls.writeLadder(project.id, stall.ticketId, ladder, next);
      renewed.push({ ...stall, ladder: next });
    }
    const first = (Math.floor(now.getTime() / HOUR_MS) * LADDER_MAX_STALLS) % renewed.length;
    return [...renewed.slice(first), ...renewed.slice(0, first)];
  }

  /** Whether the PR would be closed for a fresh build that the 90% quota stop holds (AI-1502). */
  private async rebuildHeld({ project, stall, failed }: Target): Promise<boolean> {
    if (failed.length === 0 || !(await this.deps.buildsHeld?.(project.id))) return false;
    log("INFO", "stall ladder waits for quota", { projectId: project.id, ticket: stall.ticketKey });
    return true;
  }

  /**
   * Claims the step by compare-and-set, runs it and records its outcome. `result` null: another
   * instance claimed it first; `next` null: the outcome couldn't be recorded (the stall closed).
   */
  private async once(
    t: Target,
    current: Ladder | null,
    step: LadderStep,
  ): Promise<{ result: Done | null; next: Ladder | null }> {
    const { project, stall, ticket } = t;
    const at = this.deps.now().toISOString();
    const rungs = current?.rungs ?? [];
    const rung = (d: Done): LadderRung => ({ step, ...d, note: d.note.slice(0, 300), at });
    // Claimed before it runs: two instances never run one step, and a crash counts as started.
    const claim: Ladder = {
      stallSince: stall.firstSeenAt,
      rungs: [...rungs, rung({ outcome: "started", note: "Started." })],
    };
    if (!(await this.deps.stalls.writeLadder(project.id, ticket.id, current, claim))) {
      log("INFO", "stall ladder step taken elsewhere", { ticket: stall.ticketKey, step });
      return { result: null, next: null };
    }
    let result: Done;
    try {
      result = await this.run(step, t);
    } catch (err) {
      result = { outcome: "failed", note: `Failed: ${errorText(err)}` };
    }
    const next: Ladder = { stallSince: stall.firstSeenAt, rungs: [...rungs, rung(result)] };
    if (await this.deps.stalls.writeLadder(project.id, ticket.id, claim, next)) {
      return { result, next };
    }
    log("WARNING", "stall ladder result not recorded", { ticket: stall.ticketKey, step });
    return { result, next: null };
  }

  private async run(step: LadderStep, t: Target): Promise<Done> {
    const { project, repo, ticket, pr, failed } = t;
    const skipped = (note: string): Done => ({ outcome: "skipped", note });
    switch (step) {
      case "update_from_main":
        return this.updateFromMain(repo, pr, failed);
      case "fix": {
        const run = await this.deps.fixer.fixStalled(project, ticket);
        return run
          ? { outcome: "started", note: `Started a fix task on PR #${pr.number}.` }
          : skipped(
              "No fix task fits: its checks pass, it isn't an agent PR, or its fix caps hold.",
            );
      }
      case "fresh_build": {
        // Only a red PR is rebuilt: a green one stalled on review, the queue or a lease stays.
        if (failed.length === 0) return skipped("No required check fails on it: the PR stays.");
        const started = await this.deps.freshBuilds.request(
          project.id,
          ticket.id,
          AUTOPILOT_ACTOR,
          true,
        );
        return {
          outcome: "started",
          note: `Closed PR #${pr.number} and ${started.run ? "started" : "queued"} a fresh build from main.`,
        };
      }
      case "release_lease":
        return (await this.deps.leases.release(project.id, ticket.id))
          ? {
              outcome: "started",
              note: "Released its file lease, so tickets held behind it can build.",
            }
          : skipped("It holds no file lease.");
    }
  }

  /** Step 1: the PR takes main in when main has since fixed the checks that fail on it. */
  private async updateFromMain(
    repo: string,
    pr: PullRequest,
    failed: readonly HeadCheck[],
  ): Promise<Done> {
    const skipped = (note: string): Done => ({ outcome: "skipped", note });
    if (failed.length === 0) return skipped("No required check fails on it.");
    const tip = await this.deps.host.branchSha(repo, pr.baseRef);
    if (!tip) return skipped("Main's latest commit couldn't be read.");
    const onMain = await this.deps.host.listHeadChecks(repo, tip);
    if (!mainFixed(failed, onMain.items)) return skipped("Main hasn't fixed its failing checks.");
    if ((await this.deps.host.headContains(repo, pr.headSha, tip)) !== false) {
      return skipped("It already has main's latest commit.");
    }
    const result = await this.deps.host.updateBranch(repo, pr.number, pr.headSha);
    if (result === "updated") {
      return {
        outcome: "started",
        note: `Updated PR #${pr.number} from main, which passes ${failed.map((f) => f.name).join(", ")}.`,
      };
    }
    return {
      outcome: "failed",
      note:
        result === "conflict"
          ? "Its update from main conflicts."
          : "Its head moved before the update.",
    };
  }
}
