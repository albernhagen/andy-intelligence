import type { CodeHost, CodeHostEvent, Project, Run, RunStore, WorkTracker } from "@andy/contracts";
import { AGENT_BRANCH } from "./check-delivery";
import { knownTouches, pathsOutsideTouches } from "./dispatch-conflicts";
import type { FileLeases } from "./file-leases";

/**
 * AI-854: an agent PR's changed files against the `touches` its build recorded. Files outside
 * them get a system comment on the ticket listing them and are counted on the Run
 * (`touchesCheck`, `touchesOutside`). It never holds a merge: the PR keeps its place in the
 * queue and the rebase step catches a real conflict. Runs beside the gate, not in it, so a
 * failure here cannot stop a merge.
 *
 * AI-1168: a complete listing also narrows the ticket's file lease to the changed files, so a PR
 * waiting for its merge holds back only builds that edit those files.
 *
 * AI-1395: the executor opens the PR seconds before its build task reports, so the `opened` event
 * finds the build still running, with no branch recorded yet. That build counts as the owner too;
 * before, its lease stayed as wide as its touches until a later push.
 */

const MAX_LISTED = 20;
const MAX_STORED = 50;
const WATCHED = ["opened", "reopened", "synchronize", "ready_for_review"];

export type TouchesOutcome =
  { result: "ignored" } | { result: "ok" | "outside" | "unavailable"; commented: boolean };

type State = "ok" | "outside" | "unavailable";

export class PrTouchesCheck {
  constructor(
    private readonly host: Pick<CodeHost, "listChangedFiles">,
    private readonly tracker: Pick<WorkTracker, "getTicket" | "addComment">,
    private readonly runs: Pick<RunStore, "get" | "update">,
    private readonly leases: Pick<FileLeases, "narrow"> | null = null,
    /** AI-1232: wakes the project's build queue after a narrow frees files; null: no wake. */
    private readonly wake: ((projectId: string) => Promise<unknown>) | null = null,
  ) {}

  async check(event: CodeHostEvent, project: Project): Promise<TouchesOutcome> {
    const owned = await this.owner(event, project);
    if (!owned) return { result: "ignored" };
    const { run, ticket, repo, number } = owned;
    const scan = await this.scan(repo, number, run.touches);
    // Prose or empty touches name no files: nothing to compare, so no warning.
    if (!scan) return { result: "ignored" };
    const { state, outside, changed } = scan;
    if (changed && this.leases) {
      // A failed write keeps the lease as it was: it only delays other builds.
      const narrowed = await this.leases
        .narrow(ticket.projectId, ticket.id, changed)
        .catch(() => false);
      if (narrowed) await this.wakeQueue(ticket.projectId, number);
    }
    const shown = outside.slice(0, MAX_STORED);
    // One comment per change of result: later heads and rechecks of the same finding stay quiet.
    if (run.touchesCheck === state && run.touchesOutside.join("\n") === shown.join("\n")) {
      return { result: state, commented: false };
    }
    await this.runs.update(run.id, { touchesCheck: state, touchesOutside: shown }, [
      "running",
      "succeeded",
    ]);
    const body = commentFor(number, state, outside);
    // An unreadable listing that stays unreadable is said once.
    if (!body || (state === "unavailable" && run.touchesCheck === "unavailable")) {
      return { result: state, commented: false };
    }
    await this.tracker.addComment(ticket.projectId, ticket.id, body, "system");
    return { result: state, commented: true };
  }

  /** A failed wake keeps the narrowed lease: the next dispatch starts the waiting ticket. */
  private async wakeQueue(projectId: string, pr: number): Promise<void> {
    try {
      await this.wake?.(projectId);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "build queue not woken after lease narrow",
          component: "pr-touches-check",
          pr,
          error: String(err),
        }),
      );
    }
  }

  /** The agent run and ticket an open PR event belongs to; null for anything else. */
  private async owner(event: CodeHostEvent, project: Project) {
    if (event.kind !== "pull_request" || !WATCHED.includes(event.action)) return null;
    const pr = event.pullRequest;
    const m = AGENT_BRANCH.exec(pr.headRef);
    const runId = m?.[2];
    if (!m || !runId || pr.fromFork || pr.state !== "open") return null;
    const run = await this.runs.get(runId);
    if (!run?.ticketId || !ownsPr(run, project, pr.headRef)) return null;
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    if (!ticket || ticket.key !== m[1]) return null;
    return { run, ticket, repo: event.repo, number: pr.number };
  }

  /**
   * The files outside the touches and the result, with every changed path when the listing is
   * complete; null when the touches name no paths.
   */
  private async scan(
    repo: string,
    number: number,
    touches: readonly string[],
  ): Promise<{ state: State; outside: string[]; changed: string[] | null } | null> {
    // Nothing to compare against: skip the listing so a host error can't raise a warning.
    if (!knownTouches(touches)) return null;
    try {
      const files = await this.host.listChangedFiles(repo, number);
      const paths = files.items.flatMap((f) =>
        f.previousPath ? [f.path, f.previousPath] : [f.path],
      );
      const found = pathsOutsideTouches(touches, paths);
      if (found === null) return null;
      const outside = [...new Set(found)];
      // A cut-short listing proves nothing about files it didn't show; outside ones still warn.
      const state = outside.length ? "outside" : files.complete ? "ok" : "unavailable";
      return { state, outside, changed: files.complete ? paths : null };
    } catch {
      return { state: "unavailable", outside: [], changed: null };
    }
  }
}

/**
 * The build run that opened this branch's PR (same checks as the gate's `agentPr`), or the build
 * still running whose id the branch names: it records its branch only when it reports (AI-1395).
 */
function ownsPr(run: Run, project: Project, headRef: string): boolean {
  if (!run.ticketId || run.projectId !== project.id || run.step !== "build" || run.outcome) {
    return false;
  }
  if (run.status === "succeeded") return run.branch === headRef;
  return run.status === "running" && (run.branch === null || run.branch === headRef);
}

function commentFor(number: number, state: State, outside: readonly string[]): string | null {
  if (state === "outside") {
    const more = outside.length - MAX_LISTED;
    const list = outside.slice(0, MAX_LISTED).join(", ") + (more > 0 ? ` and ${more} more` : "");
    return `PR #${number} changes files outside this ticket's touches: ${list}. The merge is not held.`;
  }
  if (state === "unavailable")
    return `touches check unavailable for PR #${number}. The merge is not held.`;
  return null;
}
