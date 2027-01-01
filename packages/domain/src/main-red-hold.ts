import type {
  CodeHost,
  HeadCheck,
  Listing,
  MainRerun,
  MergeQueueStore,
  PrFixState,
  Project,
  PullRequest,
  RequiredCheck,
  Run,
  RunStore,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { failedRequiredChecks } from "./failed-required-checks";
import { testFilesIn } from "./main-fixed-checks";
import { isFixTicketFor } from "./main-fixes";
import { missingRequiredChecks, statusChecksOnly } from "./missing-checks";

/**
 * AI-1566: a PR whose failed required checks all fail on the default branch too, for the same
 * reason, gets no fix task and no flag: main's own fix (ADR-0225) comes first. In medi on Jan 1 a
 * broken main failed every open PR, and three fix tasks started on PRs none of them could fix.
 *
 * - **Same reason**: every test file the PR's check log names, main's names too; when neither log
 *   names one, the same check failing is enough. A test file only the PR fails starts its fix.
 * - **Main is still red** while its one re-run goes, and while a newer commit's check has no
 *   result yet: the last result known (`mainRerun` on the merge queue's record) stands.
 * - **Main is green again**: GitHub merges main into the PR that waited, and its checks run on the
 *   new head. A fix starts only if they fail there.
 * - The PR of the "Fix main" ticket is never held, and when main's checks can't be read nothing is.
 *
 * An agent PR's wait is recorded on its build run (`prFix.waiting`: `main_red`). A session's PR
 * stores nothing (AI-1226): its wait is kept in memory, and after a restart between its last look
 * and main's recovery it gets its fix task as before.
 *
 * Check logs are untrusted (a PR's code writes them): they are only compared, never stored or put
 * in a prompt here. A PR that copies main's failure only delays its own fix until main is green.
 */

/** Characters of a check's log read for the test files it names: its end, past long stack traces. */
const LOG_CHARS = 200_000;
/** Failed test files compared per log: a broken main can fail many at once. */
const MAX_FILES = 500;
/** Main's failed runs of one check compared at most (ADR-0191: each is a log read). */
const MAX_MAIN_RUNS = 5;
/** Check logs whose test files are remembered (a finished check's log never changes). */
const MAX_LOGS = 200;

const PASSED = new Set(["success", "neutral", "skipped"]);

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "main-red-hold", ...fields }));
}

/** The PR's failed checks against main's: all red there alike, all green there, or neither. */
type AgainstMain = "red" | "green" | "other";

interface Compared {
  repo: string;
  pr: PullRequest;
  required: readonly RequiredCheck[];
  /** The PR's failed required checks. */
  failed: readonly HeadCheck[];
}

/** One look at a red PR by the fix dispatcher. */
export interface HoldLook extends Compared {
  project: Project;
  ticket: Ticket;
  /** The build run that opened the PR; null for a session's. */
  run: Run | null;
  state: PrFixState;
  /** Records that the fix waits for main. */
  wait: () => Promise<void>;
  /** Forgets the wanted fix: the PR's new head is judged on its own. */
  clear: () => Promise<unknown>;
}

export interface MainRedHoldDeps {
  host: Pick<
    CodeHost,
    | "branchSha"
    | "listRequiredChecks"
    | "listHeadChecks"
    | "checkLog"
    | "headContains"
    | "updateBranch"
    | "getPullRequest"
  >;
  /** Main's re-run round, on the repo's merge queue record. */
  rounds: Pick<MergeQueueStore, "get">;
  tracker: Pick<WorkTracker, "getProject">;
  runs: Pick<RunStore, "listForTicket">;
  now: () => Date;
}

/** What main's tip says of one check; `ids`: the failed runs. */
type OnMain = { state: "passed" | "pending" | "missing" } | { state: "failed"; ids: number[] };

export class MainRedHold {
  /** Session PRs that wait, by PR URL: the head they wait on. */
  private readonly sessions = new Map<string, string>();
  private readonly files = new Map<number, string[]>();

  constructor(private readonly deps: MainRedHoldDeps) {}

  /** True when the PR's fix waits for main, or main was just merged into it: nothing starts. */
  async holds(look: HoldLook): Promise<boolean> {
    const { pr, run, ticket } = look;
    const waited = this.waited(pr, look.state);
    const { against, tip } = await this.compare(look, ticket, waited);
    if (against === "red") {
      if (!run) this.sessions.set(pr.url, pr.headSha);
      await look.wait();
      return true;
    }
    const held = against === "green" && waited && (await this.takeMain(look, tip));
    if (!held) this.sessions.delete(pr.url);
    return held;
  }

  /**
   * For the stall repair and its ladder: whether the ticket's open PR fails only what main fails
   * for the same reason, so it is main's fix that moves it. Never throws: unknown is no.
   */
  async waitsOnMain(
    project: Pick<Project, "repos">,
    ticket: Ticket,
    number: number,
  ): Promise<boolean> {
    const repo = project.repos[0];
    if (!repo) return false;
    const { host, now, runs } = this.deps;
    try {
      const pr = await host.getPullRequest(repo, number);
      if (pr?.state !== "open" || !pr.intoDefaultBranch) return false;
      const required = await host.listRequiredChecks(repo, pr.baseRef);
      const checks = await host.listHeadChecks(repo, pr.headSha);
      const builds = await runs.listForTicket(ticket.projectId, ticket.id, "build");
      const state = builds.find((b) => b.links.pullRequest === pr.url)?.prFix ?? null;
      const { failed, reviewFailed } = failedRequiredChecks(required, checks, now(), {
        headSha: pr.headSha,
        refusal: state?.scanRefusal,
      });
      if (failed.length === 0 || reviewFailed.length > 0) return false;
      const waited = this.waited(pr, state);
      return (await this.compare({ repo, pr, required, failed }, ticket, waited)).against === "red";
    } catch (err) {
      log("WARNING", "stalled PR not compared with main", { repo, pr: number, error: String(err) });
      return false;
    }
  }

  /** Whether an earlier look held this head of the PR. */
  private waited(pr: PullRequest, state: PrFixState | null): boolean {
    if (this.sessions.get(pr.url) === pr.headSha) return true;
    return state?.waiting === "main_red" && state.wantedHeadSha === pr.headSha;
  }

  /** Main is green where the PR failed: merge it in. False: the PR has it and fails on its own. */
  private async takeMain({ project, repo, pr, clear }: HoldLook, tip: string): Promise<boolean> {
    const { host, tracker } = this.deps;
    try {
      if ((await host.headContains(repo, pr.headSha, tip)) === true) return false;
      const fresh = (await tracker.getProject(project.id)) ?? project;
      // A PR that conflicts waits for its update from main, which makes the same new head.
      if (fresh.paused || !fresh.buildEnabled || pr.conflicts === true) return true;
      const merged = await host.updateBranch(repo, pr.number, pr.headSha);
      log("INFO", "main merged into a PR that waited for it", { repo, pr: pr.number, merged });
      if (merged === "updated") {
        this.sessions.delete(pr.url);
        await clear();
      }
    } catch (err) {
      // Still waiting: the next look tries again, and the stall repair sees a PR nothing moves.
      log("WARNING", "main not merged into a waiting PR", {
        repo,
        pr: pr.number,
        error: String(err),
      });
    }
    return true;
  }

  /**
   * The PR's failed checks against main's latest commit. `waited`: it was held before, so a check
   * main has fixed since doesn't release it while another is still red there.
   */
  private async compare(
    look: Compared,
    ticket: Ticket,
    waited: boolean,
  ): Promise<{ against: AgainstMain; tip: string }> {
    const { repo, pr, required, failed } = look;
    const other = { against: "other" as const, tip: "" };
    try {
      const round = (await this.deps.rounds.get(repo)).mainRerun;
      if (round?.fix?.ticketId === ticket.id || isFixTicketFor(ticket, repo)) return other;
      const wants = failed.map((check) => ({
        check,
        want: statusChecksOnly(required).find((r) => r.name === check.name),
      }));
      const tip = await this.deps.host.branchSha(repo, pr.baseRef);
      if (!tip) throw new Error("main's latest commit isn't known");
      const names = [...new Set(failed.map((c) => c.name))];
      const onTip = await this.deps.host.listHeadChecks(repo, tip, names);
      const found = new Set<AgainstMain>();
      for (const { check, want } of wants) {
        // A check that never runs on main (a code scanning tool) is the PR's own.
        found.add(
          want ? await this.checkOn({ repo, tip, onTip, round, waited }, check, want) : "other",
        );
      }
      if (found.has("other") || (found.size > 1 && !waited)) return other;
      return { against: found.has("red") ? "red" : "green", tip };
    } catch (err) {
      log("WARNING", "main's checks not read: fix tasks start as if it were green", {
        repo,
        pr: pr.number,
        error: String(err),
      });
      return other;
    }
  }

  private async checkOn(
    at: {
      repo: string;
      tip: string;
      onTip: Listing<HeadCheck>;
      round: MainRerun | null;
      waited: boolean;
    },
    check: HeadCheck,
    want: RequiredCheck,
  ): Promise<AgainstMain> {
    const { repo, tip, onTip, round, waited } = at;
    const now = runsOf(onTip, want);
    if (now.state === "passed") return "green";
    if (now.state === "failed") return this.alike(repo, check, now.ids);
    if (now.state === "missing" && (await this.neverRuns(repo, tip, want))) return "other";
    // No result on the tip yet: the last one known stands.
    const before = await this.lastRed(repo, tip, round, want);
    if (before) return this.alike(repo, check, before);
    return waited ? "red" : "other";
  }

  /** The failed runs of `want` in main's last red round; null when it has none. */
  private async lastRed(
    repo: string,
    tip: string,
    round: MainRerun | null,
    want: RequiredCheck,
  ): Promise<number[] | null> {
    if (!round || round.outcome === "passed") return null;
    const rerun = round.checks.includes(want.name.slice(0, 256)) ? round.ids : null;
    if (round.sha === tip) return rerun;
    const last = runsOf(await this.deps.host.listHeadChecks(repo, round.sha, [want.name]), want);
    if (last.state === "failed") return last.ids;
    return last.state === "pending" ? rerun : null;
  }

  /** Whether everything else on the tip finished a while ago and `want` never came (AI-994's rule). */
  private async neverRuns(repo: string, tip: string, want: RequiredCheck): Promise<boolean> {
    const all = await this.deps.host.listHeadChecks(repo, tip);
    return missingRequiredChecks([want], all, this.deps.now()).length > 0;
  }

  /** Whether the PR's failed check and main's failed runs `ids` name the same failing test files. */
  private async alike(
    repo: string,
    check: HeadCheck,
    ids: readonly number[],
  ): Promise<AgainstMain> {
    const own = await this.filesOf(repo, check.id ?? null);
    const main = await Promise.all(
      (ids.length > 0 ? ids.slice(0, MAX_MAIN_RUNS) : [null]).map((id) => this.filesOf(repo, id)),
    );
    const onMain = new Set(main.flat());
    const same =
      own.length > 0 ? own.every((f) => onMain.has(f)) : main.some((files) => files.length === 0);
    return same ? "red" : "other";
  }

  /** The failed test files a finished check's log names; none when it has no log. */
  private async filesOf(repo: string, id: number | null): Promise<string[]> {
    if (id === null) return [];
    const known = this.files.get(id);
    if (known) return known;
    const text = await this.deps.host.checkLog(repo, id, LOG_CHARS);
    const files = testFilesIn([text], MAX_FILES);
    if (text !== null) {
      const oldest = this.files.keys().next().value;
      if (this.files.size >= MAX_LOGS && oldest !== undefined) this.files.delete(oldest);
      this.files.set(id, files);
    }
    return files;
  }
}

/** The state of `want` on a commit, judged like the merge queue's (`mainChecksOf`). */
function runsOf(checks: Listing<HeadCheck>, want: RequiredCheck): OnMain {
  const runs = checks.items.filter(
    (c) => c.name === want.name && (want.sourceId === null || c.sourceId === want.sourceId),
  );
  if (runs.length === 0) {
    if (!checks.complete) throw new Error(`main's checks were cut short before ${want.name}`);
    return { state: "missing" };
  }
  if (runs.some((c) => c.status !== "completed")) return { state: "pending" };
  const bad = runs.filter((c) => !PASSED.has(c.conclusion ?? ""));
  if (bad.length === 0) return { state: "passed" };
  return { state: "failed", ids: bad.flatMap((c) => c.id ?? []) };
}
