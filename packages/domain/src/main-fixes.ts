import type { CodeHost, MainFixTicket, NewTicket, Ticket, WorkTracker } from "@andy/contracts";
import { flagForAndy } from "./needs-you-reason";
import { linkedPullRequest } from "./linked-pull-request";
import type { RunService } from "./runs";
import type { TicketService } from "./tickets";

/**
 * A red main starts its own fix (AI-615, ADR-0225). When main's failed required checks fail
 * again on their one re-run (AI-595, ADR-0220), the control plane files one `bug` ticket, "Fix
 * main: <check> is red", in the repo's project, moves it to Ready and starts its build task.
 * Its PR is cut from main, so it contains the red tip and merges by the AI-596 rule (ADR-0219).
 *
 * Caps (ADR-0191, ADR-0028): one ticket per red commit (the round settles once), none while
 * another fix ticket for the repo is open (a red-again commit comments on it), at most
 * `MAIN_FIX_DAILY_CAP` per repo per rolling 24 hours. Past the cap, or when the task can't
 * start, the ticket is filed but flagged Needs-you (`main_red_fix`) with the check's link and a
 * Start fix build button. A failed fix task flags like any failed build.
 */
export interface MainFixer {
  /**
   * `checks` failed again on main's tip `sha` after their re-run: files (or reuses) the fix
   * ticket and starts its task. Returns the ticket to record on the round; null when none.
   */
  redConfirmed(
    repo: string,
    projectId: string,
    sha: string,
    checks: readonly string[],
  ): Promise<MainFixTicket | null>;
  /** Main is green at `sha` again: tells the fix ticket once, unless its PR is what fixed it. */
  recovered(repo: string, fix: MainFixTicket, sha: string): Promise<void>;
}

/** Fix tickets per repo per rolling 24 hours (ADR-0191: automatic spend needs a cap). */
export const MAIN_FIX_DAILY_CAP = 3;
const DAY_MS = 24 * 60 * 60_000;
export const MAIN_FIX_PREFIX = "Fix main: ";
/**
 * Required check names come from the repo's branch rules; only short plain names reach the
 * ticket: no brackets or commas (no markdown links), at most 6 words and 80 characters.
 */
const SAFE_CHECK = /^[A-Za-z0-9._:/()#@+-]+(?: [A-Za-z0-9._:/()#@+-]+){0,5}$/;
const MAX_CHECK_CHARS = 80;
export const SAFE_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
export const SAFE_SHA = /^[0-9a-f]{7,64}$/i;
const CLOSED = new Set(["done", "cancelled"]);
const PASSED = new Set(["success", "neutral", "skipped"]);

/** The line in the body that names the repo: how a project with several repos tells them apart. */
export const repoLine = (repo: string) => `Repo: ${repo.toLowerCase()}`;

/** A plain check or job name: what may reach a ticket or a prompt (AI-867 reuses it). */
export const isPlainCheckName = (name: string): boolean =>
  name.length <= MAX_CHECK_CHARS && SAFE_CHECK.test(name);

/** The checks a ticket may name: plain names only, at most 5. */
export function safeChecks(checks: readonly string[]): string[] {
  const safe = [...new Set(checks)].filter(isPlainCheckName).slice(0, 5);
  return safe.length > 0 ? safe : ["a required check"];
}

export const mainFixTitle = (checks: readonly string[]) => {
  const names = safeChecks(checks);
  return `${MAIN_FIX_PREFIX}${names.join(", ")} ${names.length === 1 ? "is" : "are"} red`;
};

/** A fix ticket for `repo`, filed by this feature (title prefix and repo line). */
export const isFixTicketFor = (t: Pick<Ticket, "title" | "body">, repo: string) =>
  t.title.startsWith(MAIN_FIX_PREFIX) && t.body.includes(repoLine(repo));

/** AI-726: a failed deploy's fix ticket for `repo` (`deploy-fixes.ts`). */
export const DEPLOY_FIX_PREFIX = "Fix deploy: ";
export const isDeployFixTicketFor = (t: Pick<Ticket, "title" | "body">, repo: string) =>
  t.title.startsWith(DEPLOY_FIX_PREFIX) && t.body.includes(repoLine(repo));

/** Either kind of automatic fix for `repo`: they share `MAIN_FIX_DAILY_CAP`. */
export const isAnyFixTicketFor = (t: Pick<Ticket, "title" | "body">, repo: string) =>
  isFixTicketFor(t, repo) || isDeployFixTicketFor(t, repo);

/** Of `fixes`, how many were filed in the rolling 24 hours before `now`. */
export const fixesToday = (fixes: readonly Pick<Ticket, "createdAt">[], now: Date) =>
  fixes.filter((t) => Date.parse(t.createdAt) > now.getTime() - DAY_MS).length;

/** One failing check and its page (the host's check page, or the commit's checks page). */
export interface FailingCheck {
  name: string;
  url: string;
}

/** The fix ticket: a small bug, built by an agent, with links only (no log text). */
export function mainFixTicket(
  repo: string,
  sha: string,
  failing: readonly FailingCheck[],
): NewTicket {
  const names = safeChecks(failing.map((f) => f.name));
  const short = sha.slice(0, 12);
  const commit = `https://github.com/${repo}/commit/${sha}`;
  const links = failing
    .filter((f) => names.includes(f.name))
    .map((f) => `- \`${f.name}\`: ${f.url}`);
  return {
    type: "bug",
    title: mainFixTitle(names),
    body: [
      `Main is red on ${repo}: the required check(s) ${names.map((n) => `\`${n}\``).join(", ")} failed on [${short}](${commit}) and failed again when the merge queue re-ran them once (AI-595). Every merge onto main waits until it is green.`,
      repoLine(repo),
      `Red commit: ${sha}`,
      ["Failing checks:", ...(links.length > 0 ? links : [`- ${commit}/checks`])].join("\n"),
      "Read the failing check's log, find the cause on main, and fix it with the smallest change on a branch from the latest main. Don't skip, quarantine or retry the check, and don't raise timeouts alone. If the check fails by timing or order, make it deterministic. The PR merges while main is red once it passes every red check (ADR-0219).",
    ].join("\n\n"),
    acceptanceCriteria: [
      `When this fix merges, the required check(s) ${names.join(", ")} shall pass on main`,
      "No check is skipped, quarantined or retried to make it pass",
    ],
    size: "S",
    sizeReason: "One red check on main; the log names the failure.",
    overrides: { assignee: "agent" },
  };
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "main-fixes", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 500);

export interface FixStartDeps {
  tracker: Pick<WorkTracker, "updateTicket" | "addComment" | "getProject">;
  tickets: Pick<TicketService, "move">;
  runs: Pick<RunService, "start" | "activeForTicket">;
  now: () => Date;
}

/** What `startFixBuild` writes when it can't start: the cause and its two notes. */
export interface FixStartNotes {
  cause: "main_red_fix" | "deploy_fix" | "bot_pr_fix";
  /** The daily cap `today` is held to; `MAIN_FIX_DAILY_CAP` when absent (AI-730 has its own). */
  cap?: number;
  /** The cap is reached. */
  capped: string;
  /** The start was refused (not for want of a slot), with the refusal's words. */
  notStarted: (why: string) => string;
  log: object;
}

/**
 * A just-filed fix ticket's start (AI-615, shared with AI-726): past the daily cap
 * (`today` fixes already filed) it is flagged Needs-you; else moved to Ready and its build
 * started. No free slot: it waits in Ready with a note. Any other refusal flags it.
 */
export async function startFixBuild(
  deps: FixStartDeps,
  ticket: Pick<Ticket, "id" | "key" | "projectId">,
  today: number,
  notes: FixStartNotes,
): Promise<void> {
  const { projectId } = ticket;
  if (today >= (notes.cap ?? MAIN_FIX_DAILY_CAP)) {
    await flagForAndy(deps.tracker, ticket, notes.cause, notes.capped, deps.now());
    log("WARNING", "fix capped", { ...notes.log, ticket: ticket.key, today });
    return;
  }
  try {
    await deps.tickets.move(projectId, ticket.id, "ready", "system");
    // Reaching Ready may already have dispatched it (ADR-0063); else start it here.
    if ((await deps.runs.activeForTicket(projectId, ticket.id)).length === 0) {
      await deps.runs.start(projectId, ticket.id, "build");
    }
    log("WARNING", "fix started", { ...notes.log, ticket: ticket.key });
  } catch (err) {
    const busy = (err as { code?: string }).code === "run_limit";
    if (busy && (await deps.tracker.getProject(projectId))?.buildEnabled) {
      // No free slot: it waits in Ready, and the next freed slot dispatches it.
      await deps.tracker.addComment(
        projectId,
        ticket.id,
        `The fix task waits in Ready for a free agent task slot: ${errorText(err)}.`,
        "system",
      );
      log("INFO", "fix waits for a slot", { ...notes.log, ticket: ticket.key });
      return;
    }
    await flagForAndy(
      deps.tracker,
      ticket,
      notes.cause,
      notes.notStarted(errorText(err)),
      deps.now(),
    );
    log("WARNING", "fix not started", { ...notes.log, ticket: ticket.key, error: errorText(err) });
  }
}

export class MainFixes implements MainFixer {
  constructor(
    private readonly host: Pick<CodeHost, "listHeadChecks" | "getPullRequest">,
    private readonly tracker: Pick<
      WorkTracker,
      "listTickets" | "getTicket" | "getProject" | "addComment" | "updateTicket" | "listEvents"
    >,
    /** Built after the merge queue (services wiring): read when a fix is due. */
    private readonly tickets: () => Pick<TicketService, "create" | "move"> | null,
    private readonly runs: Pick<RunService, "start" | "activeForTicket">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async redConfirmed(
    repo: string,
    projectId: string,
    sha: string,
    checks: readonly string[],
  ): Promise<MainFixTicket | null> {
    const tickets = this.tickets();
    if (!tickets) {
      log("WARNING", "main fix: no ticket service", { repo, sha });
      return null;
    }
    if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(sha)) return null;
    const all = await this.tracker.listTickets(projectId);
    const mine = all.filter((t) => isFixTicketFor(t, repo));
    const open = mine.find((t) => !t.archived && !CLOSED.has(t.stage));
    const failing = await this.failing(repo, sha, checks);
    if (open) {
      // One fix at a time: a newer red commit is news for the open one, not a second task.
      const lines = failing.map((f) => `\`${f.name}\` (${f.url})`).join(", ");
      await this.tracker.addComment(
        projectId,
        open.id,
        `Main is red again at ${sha.slice(0, 12)} after its re-run: ${lines}. No second fix task starts while this ticket is open.`,
        "system",
      );
      log("INFO", "main red again: fix ticket open", { repo, sha, ticket: open.key });
      return { projectId, ticketId: open.id, key: open.key, recovered: false };
    }
    // AI-726: a failed deploy's fixes share this cap.
    const today = fixesToday(
      all.filter((t) => isAnyFixTicketFor(t, repo)),
      this.now(),
    );
    const ticket = await tickets.create(projectId, mainFixTicket(repo, sha, failing), "system");
    const fix: MainFixTicket = {
      projectId,
      ticketId: ticket.id,
      key: ticket.key,
      recovered: false,
    };
    const where = failing.map((f) => `${f.name}: ${f.url}`).join("; ");
    await startFixBuild(
      { tracker: this.tracker, tickets, runs: this.runs, now: this.now },
      ticket,
      today,
      {
        cause: "main_red_fix",
        capped: `Needs you: main is red on ${repo} (${where}). This repo's cap of ${MAIN_FIX_DAILY_CAP} automatic fix tasks in 24 hours is reached, so none started. Start the fix build here, or fix main by hand.`,
        notStarted: (why) =>
          `Needs you: main is red on ${repo} (${where}) and its fix task couldn't start: ${why}. Start the fix build here once that is settled, or fix main by hand.`,
        log: { repo, sha, kind: "main" },
      },
    );
    return fix;
  }

  async recovered(repo: string, fix: MainFixTicket, sha: string): Promise<void> {
    const ticket = await this.tracker.getTicket(fix.projectId, fix.ticketId);
    if (!ticket || ticket.archived || CLOSED.has(ticket.stage) || ticket.stage === "verifying") {
      return;
    }
    const pr = linkedPullRequest(await this.tracker.listEvents(fix.projectId, fix.ticketId), [
      repo,
    ]);
    if (pr?.state === "merged") return;
    if (pr && (await this.host.getPullRequest(repo, pr.number))?.state === "merged") return;
    await this.tracker.addComment(
      fix.projectId,
      fix.ticketId,
      `Main recovered: its required checks pass at ${sha.slice(0, 12)} before this fix merged. If nothing is left to fix, cancel this ticket and close its PR; if the failure can come back, keep it and make the check deterministic.`,
      "system",
    );
    log("INFO", "main recovered before its fix", { repo, sha, ticket: fix.key });
  }

  /** The failing checks' pages on `sha`; the commit's checks page when the host has none. */
  private async failing(
    repo: string,
    sha: string,
    checks: readonly string[],
  ): Promise<FailingCheck[]> {
    const names = safeChecks(checks);
    const fallback = `https://github.com/${repo}/commit/${sha}/checks`;
    let runs: {
      name: string;
      conclusion?: string | null | undefined;
      url?: string | null | undefined;
    }[] = [];
    try {
      runs = (await this.host.listHeadChecks(repo, sha, names)).items;
    } catch (err) {
      log("WARNING", "main fix: checks read failed", { repo, sha, error: errorText(err) });
    }
    return names.map((name) => {
      const run = runs.find(
        (r) =>
          r.name === name &&
          !PASSED.has(r.conclusion ?? "") &&
          !!r.url?.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/`),
      );
      return { name, url: run?.url ?? fallback };
    });
  }
}
