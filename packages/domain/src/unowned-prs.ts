import type {
  CodeHost,
  NewTicket,
  OpenPullRequest,
  Project,
  PullRequest,
  RequiredCheck,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { fixSteps, flagUnreadable, readBotFixContext } from "./bot-fix-context";
import type { BotFixContext, RedPr } from "./bot-fix-context";
import { RULES_BRANCH_PREFIX } from "./config-proposals-pr";
import { SAFE_REPO, fixesToday, repoLine, safeChecks, startFixBuild } from "./main-fixes";
import { flagForAndy, systemReasonOf } from "./needs-you-reason";
import {
  BOT_FIX_PREFIX,
  UNOWNED_PREFIX,
  CLOSED_STAGES,
  OWNER_STAGES,
  isAnyBotFixFor,
  isBotFixTicketFor,
  isOpenOwnerFor,
  ownedPrNumber,
  prLine,
  retitleAppPrs,
} from "./pr-owner-tickets";
import type { PackagesPrFlow } from "./packages-prs";
import { isPlatformUpdatePr, type PlatformUpdateBugs } from "./platform-update-prs";
import { hasTitleKey } from "./pr-title";
import { ticketKeyFor } from "./pull-requests";
import type { RunService } from "./runs";
import { checksState, type ChecksState } from "./unowned-pr-checks";
import type { SyncRuns } from "./sync-runs";
import type { TicketService } from "./tickets";
import { closedKeysFor, followsNote, unownedKind, type UnownedKind } from "./unowned-kind";
import { offerClean, type OfferUnowned } from "./unowned-offer";
import { isScriptMerge, isWaitedOn, waitingNote } from "./unowned-waiting-note";
import { getsFix, openedBy, rulesCloseComment, safeBranch } from "./unowned-text";
import { closeSuperseded, patchReads, supersessionOrNull } from "./unowned-prs-supersede";

/**
 * PRs no ticket owns get an owner (AI-730, ADR-0253; AI-990, ADR-0475). On Dec 10 three bot PRs
 * sat for days: a Dependabot bump with its review checks cancelled, a Dependabot group with a red
 * check, and the App's weekly security review. Fix runs (ADR-0178) and updates from main
 * (ADR-0246) act only on a PR a ticket owns, so nothing looked at them.
 *
 * An open, non-draft, non-fork PR into the default branch is unowned when its branch and the
 * first line of its description name no ticket key of the project, and it is not a build's
 * `agent/` branch. Only three kinds count: another bot's (Dependabot), the App's own, and a
 * Claude session's `claude/<name>` branch with no ticket. A person's other PRs are theirs.
 * AI-1266: a session PR (a person's `claude/` or `<KEY>/` branch) whose named ticket is already
 * Done or Cancelled counts as a session's too; its owner ticket is the PR's follow-up, naming the
 * closed ticket, which is never reopened or moved.
 *
 * - Each one gets an owner ticket on the first sweep that reads it (AI-990): assigned to the
 *   agent, linked to the PR and moved to Ready for review, where the PR waits like any other.
 * - One whose required check failed over `RED_FOR_MS` ago gets one fix ticket, "Fix bot PR #N:
 *   <check> is red", built like a red main's fix (`startFixBuild`): the agent makes the same
 *   change from main plus the fix, in its own PR, and never pushes to the PR's branch (a
 *   Dependabot branch above all). A bot's fix ticket quotes the PR's changed dependencies and
 *   the failing checks' first errors, read here, since the build can't reach github.com
 *   (AI-1228, `bot-fix-context.ts`); when they can't be read, it is flagged `bot_pr_fix` and
 *   not built. At most one per PR, and `BOT_FIX_DAILY_CAP` per repo per 24
 *   hours; past it, Needs-you `bot_pr_fix` naming the cap. The App's config proposal PR gets none:
 *   it closes instead (below); nor its platform update PR (AI-1323, `platform-update-prs.ts`).
 * - A session PR that conflicts with main gets the AI-715 update from main on its owner ticket
 *   (`SyncRuns.updateOwnedPr`, its own daily cap flagged `sync_cap`).
 * - Any of the three that has been open over `WAITING_MS`, without an open fix ticket and that
 *   neither a fix nor an update from main can settle, gets its owner ticket flagged Needs-you
 *   `pr_unowned`, whose note names what it waits on and ends with exactly one recommended
 *   action, the row's primary button (AI-993, `unowned-recommend.ts`). The flag is written again
 *   only when that note changes.
 * - The App's config proposal PR (`agent-rules/` branch, AI-1042) whose required check failed over
 *   `RULES_RED_FOR_MS` ago is closed through `CodeHost.closeProposal` (comment naming the failed
 *   checks, close, branch deleted), and its owner ticket is Cancelled. The host refuses a PR
 *   with a commit that is not the App's, or whose head moved since the list read: it stays open
 *   and keeps its Needs-you row. At most `MAX_CLOSES` per run (below). The proposal stays
 *   accepted; the comment and the cancelled ticket say why the PR closed.
 * - A packages PR (`packages/` branch, AI-1435) has a stopped build waiting on it, so it is read
 *   from its first sweep: one in conflict is closed and its build starts again to ask once more;
 *   one red for `RED_FOR_MS` flags its owner ticket at once. It gets no fix ticket.
 * - A superseded PR is closed with a comment and its owner ticket Cancelled (AI-991, ADR-0479):
 *   its change is already on main (the host's trial merge changes no file), or a newer open PR
 *   from the same bot changes the same manifest entries to newer versions
 *   (`unowned-prs-supersede.ts`). Only from the host's facts: what can't be shown stays open.
 *   `CodeHost.closePullRequest` refuses a PR whose head moved since the list read; the branch
 *   is never deleted. At most `MAX_PATCH_READS` patch lists read per run.
 * - At most `MAX_CLOSES` PRs closed per project per run, config proposals and superseded PRs
 *   together; past it the rest wait for the next sweep (logged).
 * - A clean one (no required check failed or waiting) is offered to the merge queue under the
 *   project's merge mode (AI-992, ADR-0485, `PullRequestMerger.offer`; `unowned-merge.ts` holds
 *   the extra rules). One that is clean but changes owner-merge files gets its owner ticket
 *   flagged Needs-you `pr_unowned` at once, naming those files: only Andy's merge settles it.
 * - When the PR merges (Done) or closes (Cancelled), its owner ticket follows from whatever
 *   open stage it is in (webhook, or the next sweep).
 *
 * PR text is untrusted: titles are never read; branch, author and check names reach a ticket
 * only when they match a plain pattern. Forks are never acted on (anyone can open one).
 *
 * Automatic, hourly per project per instance, on any recorded delivery from its repos (as the
 * AI-537 PR sweep). Capped (ADR-0028, ADR-0191): one PR list read per repo, at most
 * `MAX_PR_READS` PRs read in detail and `MAX_NEW_TICKETS` tickets filed per run (owner and fix
 * tickets together; the rest wait for the next sweep); the project's tickets listed once per run.
 */

/** A failed required check this long ago on an unowned PR starts its fix. */
export const RED_FOR_MS = 2 * 60 * 60_000;
/** An unowned PR open this long is shown in Needs-you. */
export const WAITING_MS = 24 * 60 * 60_000;
/** Fix tickets for unowned PRs per repo per rolling 24 hours (ADR-0191). */
export const BOT_FIX_DAILY_CAP = 3;
/** PRs read in detail (the PR and its required checks) per run. */
export const MAX_PR_READS = 10;
/** Tickets filed per project per run. */
export const MAX_NEW_TICKETS = 5;
/** One automatic run per project per instance in this window. */
export const UNOWNED_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Repos read per project per run. */
export const MAX_REPOS = 5;
/** A failed required check this long ago on the App's config proposal PR closes it (AI-1042). */
export const RULES_RED_FOR_MS = 24 * 60 * 60_000;
/** PRs closed per project per run: config proposals and superseded PRs together (ADR-0191). */
export const MAX_CLOSES = 3;
function log(severity: "INFO" | "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "unowned-prs", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * The ticket that owns an unowned PR: the agent's (AI-990), with links only. Filed in Backlog,
 * then moved to Ready for review once linked (`fileOwner`).
 */
export function ownerTicket(
  repo: string,
  pr: OpenPullRequest,
  kind: UnownedKind,
  follows: string | null = null,
): NewTicket {
  return {
    type: "chore",
    title: `${UNOWNED_PREFIX}${pr.number}: opened by ${openedBy(pr, kind)}`,
    body: [
      `No ticket owned PR #${pr.number} (${pr.url}), opened by ${openedBy(pr, kind)} on ${safeBranch(pr.headRef)}, so the control plane filed this one to own it (AI-730, AI-990). The platform works the PR from here: an update from main when a session's PR conflicts, a fix ticket when a required check stays red. It closes itself when the PR merges or closes.`,
      // AI-1266: a session PR naming a ticket already Done or Cancelled: this is its follow-up.
      ...(follows ? [followsNote(pr.number, follows)] : []),
      repoLine(repo),
      prLine(repo, pr.number),
    ].join("\n\n"),
    acceptanceCriteria: [`PR #${pr.number} is merged or closed`],
    size: "S",
    sizeReason: "One open PR to settle.",
    overrides: { assignee: "agent" },
  };
}

/**
 * An unowned red PR's fix ticket: built by an agent from main, with links and plain names, plus
 * (a bot's, AI-1228) `context` quoted as untrusted data. It never pushes to the PR's branch: a
 * fix task (ADR-0178) pushes only to a build's own branch, and a Dependabot branch is never
 * pushed to.
 */
export function botFixTicket(
  repo: string,
  pr: OpenPullRequest,
  failing: FailingLink[],
  kind: UnownedKind = "bot",
  context?: BotFixContext,
): NewTicket {
  const names = safeChecks(failing.map((f) => f.name));
  const links = failing
    .filter((f) => names.includes(f.name))
    .map((f) => `- \`${f.name}\`: ${f.url}`);
  const by = openedBy(pr, kind);
  const keepOff =
    kind === "bot"
      ? "Don't push to the bot's branch; Dependabot closes its own PR once main has the version."
      : `Don't push to the PR's branch; say in your PR's description that #${pr.number} can be closed once yours merges.`;
  return {
    type: "bug",
    title: `${BOT_FIX_PREFIX}${pr.number}: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} red`,
    body: [
      `PR #${pr.number} (${pr.url}), opened by ${by} on ${safeBranch(pr.headRef)}, has had its required check(s) ${names.map((n) => `\`${n}\``).join(", ")} failing for over 2 hours, and no ticket owns it (AI-730).`,
      repoLine(repo),
      prLine(repo, pr.number),
      ["Failing checks:", ...(links.length ? links : [`- ${pr.url}/checks`])].join("\n"),
      fixSteps(context, pr.number, keepOff),
    ].join("\n\n"),
    acceptanceCriteria: [
      `When this fix merges, main has the change PR #${pr.number} proposed and its required checks pass`,
      "No check is skipped, quarantined or retried to make it pass",
    ],
    size: "S",
    sizeReason: "One PR's change and the red check it trips.",
    overrides: { assignee: "agent" },
  };
}

export interface FailingLink {
  name: string;
  url: string;
}

export interface UnownedSweepResult {
  repos: number;
  unowned: number;
  prsRead: number;
  fixes: number[];
  flagged: number[];
  synced: number[];
  /** PRs whose owner ticket this run filed (AI-990). */
  owned: number[];
  settled: string[];
  /** PRs closed: config proposals (AI-1042) and superseded PRs (AI-991). */
  closed: number[];
  /** PRs offered to the merge queue and queued or merged (AI-992). */
  offered: number[];
  /** AI-1310: App PRs whose title got their ticket key. */
  retitled: number[];
  /** AI-1323: red platform update PRs whose owner waits on a bug in the platform's project. */
  reported: number[];
}

export class UnownedPullRequests {
  private readonly lastRun = new Map<string, number>();
  /** AI-992: the merge queue's offer, wired once at startup (`offerWith`); null: none. */
  private offer: OfferUnowned | null = null;
  /** AI-1323: files a red platform update PR's bug in the platform's project; null: none. */
  private updates: Pick<PlatformUpdateBugs, "red"> | null = null;

  /** AI-1435: the builds waiting on a packages PR; null: none. */
  private packages: Pick<PackagesPrFlow, "settled"> | null = null;

  constructor(
    private readonly host: Pick<
      CodeHost,
      | "listOpenPullRequestSummaries"
      | "getPullRequest"
      | "listHeadChecks"
      | "listRequiredChecks"
      | "closeProposal"
      | "closePullRequest"
      | "mergeChangesNothing"
      | "listChangedPatches"
      | "checkLog"
      | "retitlePullRequest"
    >,
    private readonly tracker: Pick<
      WorkTracker,
      | "listTickets"
      | "listEvents"
      | "getProject"
      | "addComment"
      | "updateTicket"
      | "linkPullRequest"
    >,
    /** Built after the services that need it (wiring): read when a ticket is due. */
    private readonly tickets: () => Pick<TicketService, "create" | "move"> | null,
    private readonly runs: Pick<RunService, "start" | "activeForTicket">,
    private readonly syncs: Pick<SyncRuns, "updateOwnedPr"> | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** AI-992: wires the merge queue's offer in, once at startup; returns this sweep. */
  offerWith(offer: OfferUnowned): this {
    this.offer = offer;
    return this;
  }

  /** AI-1435: wires in the builds waiting on a packages PR, once at startup; returns this sweep. */
  releasePackagesWith(packages: Pick<PackagesPrFlow, "settled">): this {
    this.packages = packages;
    return this;
  }

  /** AI-1323: wires the platform update bugs in, once at startup; returns this sweep. */
  reportPlatformUpdatesWith(updates: Pick<PlatformUpdateBugs, "red">): this {
    this.updates = updates;
    return this;
  }

  /** The automatic trigger: sweeps unless this project swept within the interval. Never throws. */
  async maybeSweep(project: Project): Promise<UnownedSweepResult | null> {
    const at = this.now().getTime();
    const last = this.lastRun.get(project.id);
    if (last !== undefined && at - last < UNOWNED_SWEEP_INTERVAL_MS) return null;
    this.lastRun.set(project.id, at);
    try {
      const result = await this.sweep(project);
      if (result.unowned || result.settled.length) log("INFO", "unowned PR sweep", result);
      return result;
    } catch (err) {
      log("WARNING", "unowned PR sweep failed", { projectId: project.id, error: errorText(err) });
      return null;
    }
  }

  /**
   * A PR naming no ticket merged or closed (webhook): moves the open ticket that owns it, if any,
   * to Done or Cancelled from whatever stage it is in. Never throws. AI-1147: reads one open
   * stage at a time, most likely first, and stops at the owner, so a close never reads the
   * project's Done and Cancelled tickets (ADR-0191: capped reads).
   */
  async closed(project: Project, repo: string, number: number, merged: boolean): Promise<void> {
    try {
      let owner: Ticket | undefined;
      for (const stage of OWNER_STAGES) {
        const listed = await this.tracker.listTickets(project.id, { stage });
        owner = listed.find((t) => isOpenOwnerFor(t, repo, number));
        if (owner) break;
      }
      if (owner) await this.settle(owner, number, merged ? "merged" : "closed");
    } catch (err) {
      log("WARNING", "unowned PR close not applied", { repo, number, error: errorText(err) });
    }
  }

  async sweep(project: Project): Promise<UnownedSweepResult> {
    const result: UnownedSweepResult = {
      repos: 0,
      unowned: 0,
      prsRead: 0,
      fixes: [],
      flagged: [],
      synced: [],
      owned: [],
      settled: [],
      closed: [],
      offered: [],
      retitled: [],
      reported: [],
    };
    const now = this.now();
    let tickets: Ticket[] | null = null;
    const allTickets = async () => (tickets ??= await this.tracker.listTickets(project.id));
    let filed = 0;
    const patches = patchReads();
    let closesCapped = false;
    for (const repo of project.repos.slice(0, MAX_REPOS)) {
      if (!SAFE_REPO.test(repo)) continue;
      const listing = await this.host.listOpenPullRequestSummaries(repo);
      if (!listing) continue;
      result.repos++;
      const open = new Set(listing.items.map((p) => p.number));
      // AI-1266: the project's Done and Cancelled keys, read only when a session PR names a key.
      const closed = await closedKeysFor(project.key, listing.items, allTickets);
      const unowned = listing.items
        .map((pr) => ({ pr, kind: unownedKind(project.key, pr, closed) }))
        .filter((u): u is { pr: OpenPullRequest; kind: UnownedKind } => u.kind !== null)
        // AI-1435: a build waits on a packages PR, so its conflict or red check is read at once.
        .filter((u) => isWaitedOn(u) || now.getTime() - Date.parse(u.pr.createdAt) >= RED_FOR_MS)
        // Oldest first: the longest wait is settled first when the caps bite.
        .sort((a, b) => a.pr.createdAt.localeCompare(b.pr.createdAt));
      result.unowned += unowned.length;
      // A replacing PR may be younger than the sweep's 2 hours: any open unowned bot PR counts.
      const bots = listing.items.filter((p) => unownedKind(project.key, p) === "bot");

      // Open owner tickets, in any stage, whose PR left the list are settled (only from a
      // complete list), which also catches a missed close delivery.
      if (listing.complete) {
        for (const t of await allTickets()) {
          const n = ownedPrNumber(t, repo);
          if (!n || open.has(n) || !isOpenOwnerFor(t, repo, n)) continue;
          const pr = await this.host.getPullRequest(repo, n);
          if (!pr || pr.state === "open") continue;
          await this.settle(t, n, pr.state);
          result.settled.push(t.key);
        }
      }
      // AI-1310: an App PR whose title names no ticket gets its ticket's key (the title check).
      const ownerOf = async (pr: OpenPullRequest) => {
        const all = await allTickets();
        const found = all.find((t) => isOpenOwnerFor(t, repo, pr.number));
        if (found || filed >= MAX_NEW_TICKETS || unownedKind(project.key, pr) !== "app")
          return found ?? null;
        filed++;
        result.owned.push(pr.number);
        all.push(await this.fileOwner(project, repo, pr, "app"));
        return all.at(-1) ?? null;
      };
      const retitled = await retitleAppPrs(this.host, project.key, repo, listing.items, ownerOf);
      result.retitled.push(...retitled);
      if (!unowned.length) continue;

      let listed: RequiredCheck[] | null = null;
      for (const { pr, kind } of unowned) {
        if (result.prsRead >= MAX_PR_READS) {
          log("INFO", "unowned PR reads capped", {
            projectId: project.id,
            repo,
            cap: MAX_PR_READS,
          });
          break;
        }
        result.prsRead++;
        const all = await allTickets();
        const fixes = all.filter((t) => isBotFixTicketFor(t, repo, pr.number));
        const openFix = fixes.find((t) => !t.archived && !CLOSED_STAGES.has(t.stage));
        let owner = all.find((t) => isOpenOwnerFor(t, repo, pr.number));
        const full = await this.host.getPullRequest(repo, pr.number);
        if (!full || full.state !== "open" || !full.intoDefaultBranch) continue;
        // AI-990: every unowned PR gets its owner ticket on the first sweep that reads it.
        if (!owner) {
          if (filed >= MAX_NEW_TICKETS) {
            log("INFO", "unowned PR tickets capped", {
              projectId: project.id,
              repo,
              pr: pr.number,
              cap: MAX_NEW_TICKETS,
            });
            continue;
          }
          filed++;
          owner = await this.fileOwner(project, repo, pr, kind);
          all.push(owner);
          result.owned.push(pr.number);
        }

        // AI-991: a superseded PR is closed and its owner cancelled.
        if (result.closed.length >= MAX_CLOSES) {
          if (!closesCapped)
            log("INFO", "unowned PR closes capped", {
              projectId: project.id,
              repo,
              cap: MAX_CLOSES,
            });
          closesCapped = true;
        } else {
          const why = await supersessionOrNull(this.host, patches, {
            repo,
            pr,
            bot: kind === "bot",
            conflicts: full.conflicts ?? null,
            rivals: bots.filter((b) => !result.closed.includes(b.number)),
          });
          if (why) {
            const outcome = await closeSuperseded(this.host, {
              repo,
              pr,
              why,
              owner: owner.key,
              settle: () => this.settle(owner, pr.number, "closed", why.reason),
            });
            if (outcome === "closed") result.closed.push(pr.number);
            // Refused (the head moved): judged as any open PR below.
            if (outcome !== "refused") continue;
          }
        }
        // AI-1310: an App PR still without a key waits for its new title's checks, never a fix.
        if (openFix || (kind === "app" && !hasTitleKey(pr.title))) continue;
        // AI-1435: a packages PR in conflict can't be updated (its lockfile is generated): it is
        // closed and the waiting build asks again, from the newer default branch.
        if (isWaitedOn({ pr, kind }) && full.conflicts === true) {
          if (result.closed.length >= MAX_CLOSES) continue;
          if (await this.closeConflictedPackages(repo, pr, owner)) result.closed.push(pr.number);
          continue;
        }
        listed ??= await this.host.listRequiredChecks(repo, full.baseRef);
        const names = listed.map((c) => c.name);
        const headChecks = (await this.host.listHeadChecks(repo, pr.headSha, names)).items;
        const checks = checksState(listed, headChecks);
        const requiredNames = new Set(names);
        const waited = now.getTime() - Date.parse(pr.createdAt);

        // The App's config proposal PR red for a day: closed, and its owner ticket cancelled.
        const rulesRed =
          kind === "app" &&
          pr.headRef.startsWith(RULES_BRANCH_PREFIX) &&
          checks.failedAt !== null &&
          now.getTime() - Date.parse(checks.failedAt) >= RULES_RED_FOR_MS &&
          // A required check still running (or re-running) may yet pass: wait for it.
          !headChecks.some((c) => requiredNames.has(c.name) && c.status !== "completed");
        if (rulesRed && result.closed.length >= MAX_CLOSES) {
          log("INFO", "rules PR closes capped", {
            projectId: project.id,
            repo,
            pr: pr.number,
            cap: MAX_CLOSES,
          });
        } else if (rulesRed) {
          const outcome = await this.closeRules(repo, pr, checks, owner);
          if (outcome === "closed") {
            result.closed.push(pr.number);
            continue;
          }
          // The host or a write failed: nothing more for this PR this run.
          if (outcome === "failed") continue;
          // Refused (a commit not the App's, or the head moved): it keeps its Needs-you row.
        }

        // AI-992: a clean PR goes to the merge queue; one only Andy's merge settles is flagged.
        const offered = await offerClean(this.offer, (note) => this.flag(owner, note, now), {
          project,
          repo,
          number: pr.number,
          checks,
        });
        if (offered === "offered") result.offered.push(pr.number);
        if (offered === "flagged") result.flagged.push(pr.number);
        if (offered) continue;

        // A red PR: one fix ticket, ever, per PR, built from main (never on the PR's branch).
        const fixRed = checks.failed.length > 0;
        const fixDue = fixRed && fixes.length === 0 && getsFix(pr, kind);
        const redLongEnough =
          checks.failedAt !== null && now.getTime() - Date.parse(checks.failedAt) >= RED_FOR_MS;
        // AI-1323: a red platform update PR waits on one bug in the platform's project instead.
        const update = kind === "app" && isPlatformUpdatePr(pr) && fixRed && redLongEnough;
        if (update && (await this.updates?.red(project, repo, pr, owner, { checks, headChecks }))) {
          result.reported.push(pr.number);
          continue;
        }
        if (fixDue && redLongEnough) {
          if (filed < MAX_NEW_TICKETS) {
            filed++;
            const red: RedPr = { checks, headChecks, patches };
            if (await this.fileFix(project, repo, pr, kind, red)) result.fixes.push(pr.number);
          } else {
            log("INFO", "unowned PR tickets capped", {
              projectId: project.id,
              repo,
              pr: pr.number,
              cap: MAX_NEW_TICKETS,
            });
          }
          continue;
        }

        // A session PR in conflict: the update from main runs on it through its owner ticket.
        const conflicts = full.conflicts ?? null;
        // Updates from main run on the project's first repo only (`RunService.startSync`); a
        // session PR elsewhere gets the Needs-you row after a day instead.
        const primary = repo.toLowerCase() === project.repos[0]?.toLowerCase();
        const syncs = this.syncs;
        const updates =
          kind === "session" &&
          conflicts === true &&
          primary &&
          syncs !== null &&
          project.buildEnabled &&
          !project.paused;
        if (updates) {
          const started = await syncs.updateOwnedPr(project, owner, full);
          if (started && started !== "merge_batch") result.synced.push(pr.number);
        }

        // Needs-you only for what the platform can't settle: a fix still due or an update from
        // main (whose stop or cap flags the owner itself) needs nothing from Andy yet.
        // AI-1435: a red packages PR can't fix itself, and one with a script is Andy's to merge
        // (AI-1455), so the build waiting on it doesn't wait out the day.
        const stuck =
          (isWaitedOn({ pr, kind }) && fixRed && redLongEnough) ||
          isScriptMerge({ pr, kind }, checks);
        if ((waited < WAITING_MS && !stuck) || fixDue || updates) continue;
        const note = waitingNote(repo, pr, kind, {
          conflicts,
          checks,
          fixClosed: fixes.length > 0,
        });
        if (await this.flag(owner, note, now)) result.flagged.push(pr.number);
      }
    }
    return result;
  }

  /**
   * Closes a red config proposal PR through the host, which refuses one with a commit that is
   * not the App's or whose head moved from `pr.headSha`; then cancels its owner ticket. Never
   * throws: a failed close or write is logged and leaves the owner ticket as it was.
   */
  private async closeRules(
    repo: string,
    pr: OpenPullRequest,
    checks: ChecksState,
    owner: Ticket | null,
  ): Promise<"closed" | "refused" | "failed"> {
    const failedChecks = safeChecks(checks.failed);
    let closed: boolean;
    try {
      closed = await this.host.closeProposal(
        repo,
        pr.number,
        pr.headSha,
        rulesCloseComment(checks.failed),
      );
    } catch (err) {
      log("WARNING", "rules PR close failed", { repo, pr: pr.number, error: errorText(err) });
      return "failed";
    }
    if (!closed) {
      log("INFO", "rules PR close refused", { repo, pr: pr.number });
      return "refused";
    }
    log("INFO", "rules PR closed", { repo, pr: pr.number, failedChecks });
    if (owner) {
      try {
        await this.settle(
          owner,
          pr.number,
          "closed",
          `PR #${pr.number} closed automatically: its required check(s) ${failedChecks.join(", ")} failed over a day ago. The config proposal stays accepted.`,
        );
      } catch (err) {
        // The closed webhook or the next sweep settles it.
        log("WARNING", "rules PR owner not settled", {
          repo,
          pr: pr.number,
          ticket: owner.key,
          error: errorText(err),
        });
      }
    }
    return "closed";
  }

  /**
   * Closes a packages PR that conflicts with the default branch (AI-1435). The waiting build is
   * released first, so the close's own webhook finds nothing to hand back to Andy. False when the
   * host refused or failed: the next sweep tries again.
   */
  private async closeConflictedPackages(
    repo: string,
    pr: OpenPullRequest,
    owner: Ticket,
  ): Promise<boolean> {
    const reason = `PR #${pr.number} closed automatically: it conflicts with a newer change, and the waiting build asks for its packages again.`;
    try {
      await this.packages?.settled(owner, pr.number, "outdated");
      if (!(await this.host.closeProposal(repo, pr.number, pr.headSha, reason))) return false;
      await this.settle(owner, pr.number, "closed", reason);
      log("INFO", "packages PR in conflict closed", { repo, pr: pr.number });
      return true;
    } catch (err) {
      log("WARNING", "packages PR close failed", { repo, pr: pr.number, error: errorText(err) });
      return false;
    }
  }

  /**
   * Files the owner ticket, links it to the PR (so its action opens the PR) and moves it to Ready
   * for review, where an open PR waits (AI-990). The move is the system's, forced: moving through
   * the ticket service would dispatch a build from Ready, and this ticket has nothing to build.
   */
  private async fileOwner(
    project: Project,
    repo: string,
    pr: OpenPullRequest,
    kind: UnownedKind,
  ): Promise<Ticket> {
    const tickets = this.tickets();
    if (!tickets) throw new Error("no ticket service");
    // AI-1266: the closed ticket a session PR names, if any; only the sweep's closed keys get here.
    const follows = ticketKeyFor(project.key, pr);
    const ticket = await tickets.create(project.id, ownerTicket(repo, pr, kind, follows), "system");
    await this.tracker.linkPullRequest(
      project.id,
      ticket.id,
      { number: pr.number, url: pr.url, state: "open", mergeSha: null },
      "system",
    );
    const owner = await this.tracker.updateTicket(
      project.id,
      ticket.id,
      {
        stage: {
          to: "ready_for_review",
          forced: true,
          reason: `PR #${pr.number} is open: this ticket owns it until it merges or closes.`,
        },
      },
      "system",
    );
    log("INFO", "unowned PR got an owner ticket", { repo, pr: pr.number, ticket: ticket.key });
    return owner;
  }

  /**
   * Flags the owner ticket with the note unless its last flag said the same (flagged still, or
   * cleared by Andy: a cleared flag comes back only when the reason changes). Reads the
   * timeline only for an owner that isn't flagged. True when written.
   */
  private async flag(owner: Ticket, note: string, now: Date): Promise<boolean> {
    const stored = owner.needsYouReason;
    const fresh = systemReasonOf("pr_unowned", note, now);
    if (owner.needsAttention) {
      if (
        stored?.kind === "system" &&
        stored.cause === "pr_unowned" &&
        stored.note === fresh.note
      ) {
        return false;
      }
    } else {
      const events = await this.tracker.listEvents(owner.projectId, owner.id);
      const last = events.findLast(
        (e) =>
          e.kind === "comment" && e.actor === "system" && e.body?.startsWith("Needs you: PR #"),
      );
      if (last?.body === note) return false;
    }
    await flagForAndy(this.tracker, owner, "pr_unowned", note, now);
    return true;
  }

  private async fileFix(
    project: Project,
    repo: string,
    pr: OpenPullRequest,
    kind: UnownedKind,
    red: RedPr,
  ): Promise<boolean> {
    const tickets = this.tickets();
    if (!tickets) throw new Error("no ticket service");
    // Re-read just before filing: another instance's sweep may have filed it meanwhile. This
    // narrows the race to the create itself; the per-PR and daily caps bound what's left.
    const fresh = await this.tracker.listTickets(project.id);
    if (fresh.some((t) => isBotFixTicketFor(t, repo, pr.number))) return false;
    const failing = red.checks.failed.map((name) => ({ name, url: `${pr.url}/checks` }));
    const today = fixesToday(
      fresh.filter((t) => isAnyBotFixFor(t, repo)),
      this.now(),
    );
    // AI-1228: a bot's fix carries the PR's change and first errors; its build can't read them.
    const context =
      kind === "bot" ? await readBotFixContext(this.host, repo, pr.number, red) : undefined;
    const ticket = await tickets.create(
      project.id,
      botFixTicket(repo, pr, failing, kind, context),
      "system",
    );
    const where = `PR #${pr.number} (${pr.url}), opened by ${openedBy(pr, kind)},`;
    const stop =
      context && (await flagUnreadable(this.tracker, ticket, context, where, this.now()));
    if (stop) return true;
    await startFixBuild(
      { tracker: this.tracker, tickets, runs: this.runs, now: this.now },
      ticket,
      today,
      {
        cause: "bot_pr_fix",
        cap: BOT_FIX_DAILY_CAP,
        capped: `Needs you: ${where} is red. This repo's cap of ${BOT_FIX_DAILY_CAP} automatic fix tasks for PRs no ticket owns in 24 hours (BOT_FIX_DAILY_CAP) is reached, so none started. Start the fix build here, or close the PR.`,
        notStarted: (why) =>
          `Needs you: ${where} is red and its fix task couldn't start: ${why}. Start the fix build here once that is settled, or close the PR.`,
        log: { repo, pr: pr.number, kind: `${kind}_pr` },
      },
    );
    return true;
  }

  /**
   * The PR merged (Done) or closed (Cancelled): its owner ticket has nothing left, from whatever
   * open stage it is in. Written by the system directly: the ticket is never built and has no
   * questions (an update from main on the closed PR fails on its own), and cancelling through
   * the ticket service is the owner's action.
   */
  private async settle(
    owner: Ticket,
    number: number,
    state: PullRequest["state"],
    reason?: string,
  ) {
    const merged = state === "merged";
    await this.tracker.updateTicket(
      owner.projectId,
      owner.id,
      {
        fields: { needsAttention: false },
        stage: {
          to: merged ? "done" : "cancelled",
          forced: true,
          reason:
            reason ??
            `PR #${number} ${merged ? "merged" : "closed"}: nothing left for this ticket.`,
        },
      },
      "system",
    );
    log("INFO", "unowned PR settled", { ticket: owner.key, pr: number, state });
    // AI-1435: a build waiting on this PR for its packages starts again, or goes back to Andy when
    // someone else closed it (`reason`: the platform did, as out of date).
    const how = merged ? "merged" : reason ? "outdated" : "closed";
    await this.packages?.settled(owner, number, how);
  }
}
