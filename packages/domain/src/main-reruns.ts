import {
  WorkTrackerError,
  type CodeHost,
  type MainRerun,
  type MergeQueueState,
  type MergeQueueStore,
  type WorkTracker,
} from "@andy/contracts";
import type { MainFixer } from "./main-fixes";
import { readMainChecks } from "./merge-facts";
import type { MainChecks } from "./merge-verdict";

/**
 * Re-runs a red default branch's failed required checks once (AI-595, ADR-0220) for the merge
 * queue, reads whether the re-run settled, and files a ticket when a check passed only on its
 * re-run. The re-run never counts as a fix: a check that needs one is nondeterministic, and the
 * ticket asks for the cause to be fixed, never for retries.
 */
export interface MainRerunner {
  /**
   * Starts a re-run of each failed run of `checks` on the default branch's tip `sha`; returns the
   * names a re-run started for and the ids of the failed runs it replaces (empty: the host refused
   * them all, or a read failed).
   */
  rerunFailed(repo: string, sha: string, checks: readonly string[]): Promise<RerunStarted>;
  /**
   * The default branch's required checks on `sha` now; null when they couldn't be read. Runs in
   * `replaced` are left out: until the host lists a re-run's new run, its check reads as running.
   */
  mainState(repo: string, sha: string, replaced: readonly number[]): Promise<MainChecks | null>;
  /** `checks` failed on `sha` and passed only on their re-run: one ticket per check, deduped. */
  flaky(repo: string, projectId: string, sha: string, checks: readonly string[]): Promise<void>;
}

export interface RerunStarted {
  checks: string[];
  /** The failed check runs a re-run replaces. */
  ids: number[];
}

/** Checks one round re-runs at most (ADR-0028: each is an Actions job's minutes). */
export const MAX_RERUNS_PER_ROUND = 20;
const CLOSED = new Set(["done", "cancelled"]);
const PASSED = new Set(["success", "neutral", "skipped"]);

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "main-reruns", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/** A check's name as the round's record keeps it. */
const storedName = (check: string) => check.slice(0, 256);

/** The ticket title for a check that passed only on its re-run: one open ticket per check. */
export const flakyTitle = (check: string) => `Make the ${check} check deterministic`;

export class MainCheckReruns implements MainRerunner {
  constructor(
    private readonly host: Pick<
      CodeHost,
      "getRepo" | "listHeadChecks" | "listRequiredChecks" | "rerunCheck"
    >,
    private readonly tracker: Pick<WorkTracker, "listTickets" | "createTicket" | "addComment">,
  ) {}

  async rerunFailed(repo: string, sha: string, checks: readonly string[]): Promise<RerunStarted> {
    const names = [...new Set(checks)].slice(0, MAX_RERUNS_PER_ROUND);
    const none = { checks: [], ids: [] };
    if (names.length === 0) return none;
    let runs;
    try {
      runs = await this.host.listHeadChecks(repo, sha, names);
    } catch (err) {
      log("WARNING", "main re-run: checks read failed", { repo, sha, error: errorText(err) });
      return none;
    }
    const started = new Set<string>();
    const ids: number[] = [];
    for (const run of runs.items) {
      if (!names.includes(run.name) || run.status !== "completed") continue;
      if (PASSED.has(run.conclusion ?? "") || !run.id) continue;
      try {
        if (await this.host.rerunCheck(repo, run.id)) {
          started.add(run.name);
          ids.push(run.id);
        } else log("INFO", "main re-run refused", { repo, sha, check: run.name, id: run.id });
      } catch (err) {
        log("WARNING", "main re-run failed", { repo, sha, check: run.name, error: errorText(err) });
      }
    }
    return { checks: names.filter((n) => started.has(n)), ids };
  }

  async mainState(
    repo: string,
    sha: string,
    replaced: readonly number[],
  ): Promise<MainChecks | null> {
    const host = this.host;
    const branch = (await host.getRepo(repo).catch(() => null))?.defaultBranch;
    if (!branch) return null;
    const fresh = {
      listRequiredChecks: (r: string, b: string) => host.listRequiredChecks(r, b),
      listHeadChecks: async (r: string, at: string, names?: readonly string[]) => {
        const listing = await host.listHeadChecks(r, at, names);
        const items = listing.items.filter((c) => !c.id || !replaced.includes(c.id));
        return { ...listing, items };
      },
    };
    return readMainChecks(fresh, repo, branch, sha, "main-reruns");
  }

  async flaky(
    repo: string,
    projectId: string,
    sha: string,
    checks: readonly string[],
  ): Promise<void> {
    const open = (await this.tracker.listTickets(projectId, { archived: false })).filter(
      (t) => !t.archived && !CLOSED.has(t.stage),
    );
    const commit = `https://github.com/${repo}/commit/${sha}`;
    const seen = `\`${checks.join("`, `")}\` failed on the default branch at [${sha.slice(0, 12)}](${commit}) and passed when it was re-run once.`;
    for (const check of checks.slice(0, MAX_RERUNS_PER_ROUND)) {
      const title = flakyTitle(check);
      const found = open.find((t) => t.title === title);
      if (found) {
        await this.tracker.addComment(projectId, found.id, `Seen again: ${seen}`, "system");
        log("INFO", "flaky check seen again", { repo, check, ticket: found.key });
        continue;
      }
      const ticket = await this.tracker.createTicket(
        projectId,
        {
          title,
          type: "bug",
          body: [
            `The required check \`${check}\` on ${repo} is nondeterministic: ${seen}`,
            "",
            "The re-run kept the merge queue moving; it is not a fix. Find what makes the check depend on timing, order, shared state or the CI machine's load, and make it deterministic. Don't add retries, longer timeouts alone, or skips.",
          ].join("\n"),
        },
        "system",
      );
      log("WARNING", "flaky check ticket filed", { repo, check, ticket: ticket.key });
    }
  }
}

/** Tries at filing a red commit's fix (AI-615), and the wait before trying again. */
export const MAX_FIX_TRIES = 3;
export const FIX_RETRY_MS = 2 * 60_000;

/**
 * AI-1566: how long a running round waits for a re-run GitHub keeps refusing (it does while the
 * check's workflow still runs) before the check counts as red.
 */
export const REFUSED_RERUN_MS = 30 * 60_000;

/** Compare-and-set retries per round write; a conflict past them throws (the next event retries). */
const MAX_WRITE_RETRIES = 5;

/**
 * The merge queue's re-run rounds (AI-595, ADR-0220), kept on its record as `mainRerun`: one
 * round per red tip commit, and nothing merges onto that tip until the round settles. AI-1566: a
 * check finishing on main starts and settles it too (`look`), so a red main no PR is queued for
 * gets its fix. Calls may run side by side: every write is a compare-and-set, GitHub refuses a
 * second re-run while the first goes, and filing the fix is claimed, so one commit gets one ticket.
 */
export class RerunRounds {
  constructor(
    private readonly reruns: MainRerunner,
    private readonly store: MergeQueueStore,
    private readonly now: () => Date,
    /** AI-615 (ADR-0225): a round that fails again starts main's fix; null: holds only. */
    private readonly fixer: MainFixer | null = null,
  ) {}

  /**
   * The one round on main's red tip `sha`. `projectId`: the queue head's project, where a round
   * that settles red files its fix ticket. Returns the checks the head waits on when a round
   * started now or still runs (no hold yet); null when this tip's round settled red (now or
   * before), the tip isn't known, or the host refused every re-run (not recorded: the next event
   * on the tip tries again, e.g. once its run ends).
   */
  async start(
    repo: string,
    checks: string[],
    sha: string | null,
    projectId: string | null = null,
  ): Promise<string[] | null> {
    if (sha === null) return null;
    const round = (await this.store.get(repo)).mainRerun;
    if (round?.sha === sha) {
      // A failed filing of its fix is tried again on a later judgement (bounded, claimed).
      if (round.outcome === "failed") await this.fileFix(repo, sha, projectId, round.checks);
      if (round.outcome !== "running") return null;
      // The judge may have read the replaced runs: only a fresh read settles the round.
      const state = await this.reruns.mainState(repo, sha, round.ids);
      if (state?.state !== "failed") return round.checks;
      return (await this.redAgain(repo, round, projectId, state.failing)) ? null : round.checks;
    }
    const started = await this.rerun(repo, sha, checks);
    return started.length > 0 ? started : null;
  }

  /**
   * AI-1566: looks at the default branch's checks on `sha`, a PR queued or not: starts the round of a
   * red tip, settles a running one, retries a fix that couldn't be filed, and tells the fix ticket
   * when `sha` is green. A commit that is no longer the tip (`isTip` false) only settles green:
   * the newer commit's checks say whether main needs a fix. `released`: a round that held queued
   * PRs just passed, so the queue should move.
   */
  async look(
    repo: string,
    projectId: string,
    sha: string,
    isTip: boolean,
  ): Promise<{ state: MainChecks["state"] | null; released: boolean }> {
    const q = await this.store.get(repo);
    const round = q.mainRerun?.sha === sha ? q.mainRerun : null;
    const main = await this.reruns.mainState(repo, sha, round?.ids ?? []);
    const state = main?.state ?? null;
    if (main?.state === "failed" && isTip) await this.start(repo, main.failing, sha, projectId);
    if (state !== "passed") return { state, released: false };
    const go = (await this.settled(repo, projectId, sha)) === "go";
    if (isTip) await this.recovered(repo, sha);
    const held = round?.outcome === "running" && q.entries.length > 0;
    return { state, released: go && held };
  }

  /**
   * Re-runs `checks` on `sha` and records those that started: a new round, or more checks of the
   * one already running there. A round that settled meanwhile is left as it is.
   */
  private async rerun(repo: string, sha: string, checks: readonly string[]): Promise<string[]> {
    const started = await this.reruns.rerunFailed(repo, sha, checks);
    if (started.checks.length === 0) return [];
    const at = this.now().toISOString();
    await this.update(repo, (q) => {
      const same = q.mainRerun?.sha === sha ? q.mainRerun : null;
      if (same && same.outcome !== "running") return null;
      const round = same ?? {
        sha,
        at,
        outcome: "running",
        fix: null,
        fixTries: 0,
        fixTriedAt: null,
      };
      const names = [...(same?.checks ?? []), ...started.checks.map(storedName)];
      const mainRerun = {
        ...round,
        checks: [...new Set(names)].slice(0, MAX_RERUNS_PER_ROUND),
        ids: [...new Set([...(same?.ids ?? []), ...started.ids])].slice(0, 100),
      };
      return { ...q, mainRerun };
    });
    log("WARNING", "merge queue main re-run", { repo, sha, checks: started.checks });
    return started.checks;
  }

  /**
   * Before merging onto main's tip `sha`, its round (if any) must have settled: `go`, else what
   * the head waits for. A round that passed files the flaky-check tickets once.
   */
  async settled(repo: string, projectId: string, sha: string): Promise<string> {
    const round = (await this.store.get(repo)).mainRerun;
    if (round?.sha !== sha || round.outcome !== "running") return "go";
    const state = await this.reruns.mainState(repo, sha, round.ids);
    if (state === null) return "main_rerun: checks unknown";
    if (state.state === "running") return `main_rerun: ${round.checks.join(", ")}`;
    if (state.state === "failed") {
      // Red again between the judgement and now: the next judgement holds.
      const red = await this.redAgain(repo, round, projectId, state.failing);
      return `${red ? "main_red" : "main_rerun"}: ${state.failing.join(", ")}`;
    }
    // The ticket first: a round marked passed is never looked at again, so filing must not fail
    // after it. A failed filing waits, and the next event on the tip files it.
    try {
      await this.reruns.flaky(repo, projectId, sha, round.checks);
    } catch (err) {
      log("ERROR", "merge queue flaky ticket failed", { repo, sha, error: errorText(err) });
      return "main_rerun: filing the flaky-check ticket";
    }
    await this.settle(repo, sha, "passed");
    return "go";
  }

  /**
   * AI-615 (ADR-0225): main is red while `round` runs. A check that failed on its re-run settles
   * the round and files its fix: true. AI-1566: when only checks with no re-run yet fail (they
   * finished later, or GitHub refused them while their workflow ran), those are re-run first and
   * the round goes on: false.
   */
  private async redAgain(
    repo: string,
    round: MainRerun,
    projectId: string | null,
    failing: readonly string[],
  ): Promise<boolean> {
    const { sha } = round;
    const full = round.checks.length >= MAX_RERUNS_PER_ROUND;
    if (!full && !failing.some((c) => round.checks.includes(storedName(c)))) {
      if ((await this.rerun(repo, sha, failing)).length > 0) return false;
      if (this.now().getTime() - Date.parse(round.at) < REFUSED_RERUN_MS) return false;
    }
    await this.settle(repo, sha, "failed");
    await this.fileFix(repo, sha, projectId, failing);
    return true;
  }

  /**
   * Files the fix of the `failed` round on `sha` when it has none yet. Each try is claimed on the
   * record first (compare-and-set), so concurrent judgements file once; a failed try is retried
   * by a later judgement after `FIX_RETRY_MS`, at most `MAX_FIX_TRIES` times. A retry can't file
   * twice: the fixer reuses the repo's open fix ticket. Never throws.
   */
  private async fileFix(
    repo: string,
    sha: string,
    projectId: string | null,
    failing: readonly string[],
  ): Promise<void> {
    if (!this.fixer || !projectId) return;
    try {
      const now = this.now();
      const due = (r: MergeQueueState["mainRerun"]) =>
        r?.sha === sha &&
        r.outcome === "failed" &&
        r.fix === null &&
        r.fixTries < MAX_FIX_TRIES &&
        (r.fixTriedAt === null || now.getTime() - Date.parse(r.fixTriedAt) >= FIX_RETRY_MS);
      if (!due((await this.store.get(repo)).mainRerun)) return;
      const claimed = await this.update(repo, (q) => {
        const r = q.mainRerun;
        if (!r || !due(r)) return null;
        const tried = { ...r, fixTries: r.fixTries + 1, fixTriedAt: now.toISOString() };
        return { ...q, mainRerun: tried };
      });
      if (!claimed) return;
      const fix = await this.fixer.redConfirmed(repo, projectId, sha, failing);
      if (!fix) return;
      await this.update(repo, (q) =>
        q.mainRerun?.sha === sha ? { ...q, mainRerun: { ...q.mainRerun, fix } } : null,
      );
    } catch (err) {
      log("ERROR", "main fix not filed", { repo, sha, error: errorText(err) });
    }
  }

  /**
   * AI-615: main's tip `sha` was judged mergeable onto (not red). When the last failed round's
   * fix is still open and every required check passed on `sha` (a newer tip, or the red one re-run by
   * hand), the fix ticket
   * gets one "main recovered" comment. Never throws.
   */
  async recovered(repo: string, sha: string): Promise<void> {
    try {
      const round = (await this.store.get(repo)).mainRerun;
      const fix = round?.outcome === "failed" ? round.fix : null;
      if (!this.fixer || !round || !fix || fix.recovered) return;
      if ((await this.reruns.mainState(repo, sha, []))?.state !== "passed") return;
      const marked = await this.update(repo, (q) =>
        q.mainRerun?.sha === round.sha && q.mainRerun.fix && !q.mainRerun.fix.recovered
          ? { ...q, mainRerun: { ...q.mainRerun, fix: { ...q.mainRerun.fix, recovered: true } } }
          : null,
      );
      if (marked) await this.fixer.recovered(repo, fix, sha);
    } catch (err) {
      log("WARNING", "main recovered note failed", { repo, sha, error: errorText(err) });
    }
  }

  /** Records a running round's outcome; true when this call changed it (so it acts once). */
  private async settle(repo: string, sha: string, outcome: "passed" | "failed") {
    const changed = await this.update(repo, (q) =>
      q.mainRerun?.sha === sha && q.mainRerun.outcome === "running"
        ? { ...q, mainRerun: { ...q.mainRerun, outcome } }
        : null,
    );
    if (changed) {
      const severity = outcome === "passed" ? "WARNING" : "INFO";
      log(severity, `merge queue main re-run ${outcome}`, { repo, sha });
    }
    return changed;
  }

  /** Stores `change(q)` by compare-and-set, retried on a conflict; false when it returned null. */
  private async update(
    repo: string,
    change: (q: MergeQueueState) => MergeQueueState | null,
  ): Promise<boolean> {
    for (let i = 0; i < MAX_WRITE_RETRIES; i++) {
      const q = await this.store.get(repo);
      const next = change(q);
      if (!next) return false;
      try {
        await this.store.put(next, q.version);
        return true;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
    throw new Error(
      `the merge queue of ${repo} kept changing: gave up after ${MAX_WRITE_RETRIES} tries`,
    );
  }
}

/** The merge queue as `lookAtMain` uses it. */
export interface MainQueue {
  rounds: Pick<RerunRounds, "look"> | null;
  advance(repo: string): Promise<unknown>;
}

/**
 * AI-1566: one look at the default branch's checks on `sha` (`tip`: its latest commit), from a
 * finished check or the hourly open PR pass; the queue moves on when a round that held it passed.
 * Returns main's state; null when it couldn't be read or nothing re-runs here. Never throws.
 */
export async function lookAtMain(
  queue: MainQueue,
  projectId: string,
  at: { repo: string; sha: string; tip: string },
): Promise<MainChecks["state"] | null> {
  const repo = at.repo.toLowerCase();
  try {
    const looked = await queue.rounds?.look(repo, projectId, at.sha, at.sha === at.tip);
    if (looked?.released) await queue.advance(repo);
    return looked?.state ?? null;
  } catch (err) {
    log("ERROR", "main's checks not looked at", { repo, sha: at.sha, error: errorText(err) });
    return null;
  }
}
