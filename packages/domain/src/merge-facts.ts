import type {
  ChangedFile,
  CodeHost,
  HeadCheck,
  Listing,
  MergeMode,
  Project,
  PullRequest,
  RequiredCheck,
  ReviewFindingSource,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { REVIEW_CHECKS } from "./gate";
import { statusChecksOnly } from "./missing-checks";
import { effectiveTicketMergeMode } from "./merge-mode";
import { openFindingsOn, type MainChecks } from "./merge-verdict";
import { cascadesFrom } from "./overrides";

/**
 * Reads for the merge verdict (ADR-0124) that the gate (agent PRs) and MCP `merge_pr` (session
 * PRs, AI-220) share, so both judge a PR from the same facts.
 */

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/**
 * The ticket's mode: the stricter of the project's saved mode, its epic's override and its own
 * (`effectiveTicketMergeMode`). A project with no saved mode stays unset, so nothing merges
 * (ADR-0134).
 */
export async function ticketMergeMode(
  tracker: Pick<WorkTracker, "getTicket">,
  project: Pick<Project, "mergeMode">,
  ticket: Ticket,
): Promise<MergeMode | null> {
  if (project.mergeMode === null) return null;
  const epic = ticket.parentId
    ? cascadesFrom(await tracker.getTicket(ticket.projectId, ticket.parentId))
    : null;
  const withEpic = effectiveTicketMergeMode(project, epic?.overrides.mergeMode);
  return effectiveTicketMergeMode({ mergeMode: withEpic }, ticket.overrides.mergeMode);
}

/**
 * Open findings recorded for this head. Without a source, 0: the review checks fail on every
 * open finding (ADR-0134, Andy's answer (a)), so a clean gate already means none, and an
 * override label makes the verdict wait. With one, the PR's own verdicts (AI-957), and null
 * (wait) when the read fails.
 */
export async function openFindingsFor(
  findings: ReviewFindingSource | null,
  projectId: string,
  repo: string,
  /** AI-982: `deferred` when the platform deferred this head's should-fix (`openFindingsOn`). */
  pr: Pick<PullRequest, "number" | "headSha"> & { deferred?: boolean },
  component: string,
): Promise<number | null> {
  if (!findings) return 0;
  try {
    // AI-957: this PR's verdicts only, not the project's last 100 (about 100 reads each time).
    const own = await findings.forPull(projectId, repo, pr.number);
    const head = { repo, number: pr.number, headSha: pr.headSha };
    return openFindingsOn(own, head, pr.deferred === true);
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "review findings read failed",
        component,
        pr: pr.number,
        error: errorText(err),
      }),
    );
    return null;
  }
}

const passes = (c: HeadCheck) => ["success", "neutral", "skipped"].includes(c.conclusion ?? "");

/** The `mainChecks` fact for a PR not into the default branch: main's checks don't apply. */
export const NOT_MAIN: MainChecks = { state: "passed", failing: [] };

/**
 * The default branch's own state (AI-382, ADR-0154) from its required checks on its head:
 * `failed` when every run of a required check has completed and one didn't pass, `running` when
 * one hasn't completed or reported yet (a re-run of a failed check counts as running), else
 * `passed`. The review checks are left out: they run on PRs, never on a push. A listing cut short
 * with no failure in it is unknown (null): it never counts as green.
 */
export function mainChecksOf(
  required: readonly RequiredCheck[],
  checks: Listing<HeadCheck>,
): MainChecks | null {
  const failing: string[] = [];
  let running = false;
  // AI-1124: the code scanning rule gates merges, not the branch's own state.
  for (const want of statusChecksOnly(required).filter((r) => !REVIEW_CHECKS.includes(r.name))) {
    const found = checks.items.filter(
      (c) => c.name === want.name && (want.sourceId === null || c.sourceId === want.sourceId),
    );
    if (found.length === 0 || found.some((c) => c.status !== "completed")) running = true;
    else if (!found.every(passes)) failing.push(want.name);
  }
  if (failing.length > 0) return { state: "failed", failing: [...new Set(failing)] };
  if (!checks.complete) return null;
  return { state: running ? "running" : "passed", failing: [] };
}

/**
 * AI-596 (ADR-0219): whether every check in `failing` (main's red checks) passed on a PR's head:
 * each has at least one run there from the reporter its branch rule names, and every such run
 * completed and passed. A check with no run on a listing cut short is unknown (null); with no
 * run on a full listing, or a run still going, it hasn't passed (false). Nothing failing: true.
 */
export function headPassesChecks(
  failing: readonly string[],
  required: readonly RequiredCheck[],
  checks: Listing<HeadCheck>,
): boolean | null {
  let unknown = false;
  for (const name of failing) {
    const wants = required.filter((r) => r.name === name);
    const found = checks.items.filter(
      (c) => c.name === name && wants.some((w) => w.sourceId === null || c.sourceId === w.sourceId),
    );
    if (found.length === 0) {
      if (checks.complete) return false;
      unknown = true;
    } else if (!found.every((c) => c.status === "completed" && passes(c))) return false;
  }
  return unknown ? null : true;
}

/** `headPassesChecks` for main's red checks; true when main isn't red (nothing to pass). */
export const headPassesMainRed = (
  main: MainChecks | null,
  required: readonly RequiredCheck[],
  checks: Listing<HeadCheck>,
): boolean | null =>
  main === null
    ? null
    : headPassesChecks(main.state === "failed" ? main.failing : [], required, checks);

/** What a judge read about a PR's head that the merge verdict also uses. */
export interface HeadFacts {
  files: Listing<ChangedFile>;
  required: RequiredCheck[];
  checks: Listing<HeadCheck>;
}

/**
 * Whether the head contains the base tip that was read (only a red-main fix needs it, ADR-0219);
 * null with no tip or when the host can't say. A failure is logged with `component`.
 */
export async function upToDateFor(
  host: Pick<CodeHost, "headContains">,
  repo: string,
  pr: Pick<PullRequest, "number" | "headSha">,
  baseSha: string | null,
  component: string,
): Promise<boolean | null> {
  if (!baseSha) return null;
  try {
    return await host.headContains(repo, pr.headSha, baseSha);
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "up-to-date check failed",
        component,
        pr: pr.number,
        error: errorText(err),
      }),
    );
    return null;
  }
}

/**
 * The verdict's facts read off the PR itself: its labels (AI-215) and whether GitHub reports a
 * conflict with the base (AI-607, ADR-0222), each null when not read; and whether a required check
 * on its head, from the source its rule names, passes only by the owner's acceptance (AI-1520).
 */
export function prFacts(
  pr: Pick<PullRequest, "labels" | "conflicts">,
  { required, checks }: Pick<HeadFacts, "required" | "checks">,
): { labels: string[] | null; conflicts: boolean | null; acceptedHead: boolean } {
  const accepted = (c: HeadCheck) =>
    c.reason === "accepted" &&
    required.some((r) => r.name === c.name && (r.sourceId === null || r.sourceId === c.sourceId));
  return {
    labels: pr.labels ?? null,
    conflicts: pr.conflicts ?? null,
    acceptedHead: checks.items.some(accepted),
  };
}

/**
 * The verdict's main facts for a PR (AI-382, AI-596): main's checks on `tipSha` (only into the
 * default branch) and whether the head passes the
 * ones that are red.
 */
export async function mainFactsFor(
  host: Pick<CodeHost, "listRequiredChecks" | "listHeadChecks">,
  repo: string,
  pr: Pick<PullRequest, "intoDefaultBranch" | "baseRef">,
  tipSha: string | null,
  head: Pick<HeadFacts, "required" | "checks">,
  component: string,
): Promise<{ mainChecks: MainChecks | null; headPassesMainRed: boolean | null }> {
  const mainChecks = pr.intoDefaultBranch
    ? await readMainChecks(host, repo, pr.baseRef, tipSha, component)
    : NOT_MAIN;
  return {
    mainChecks,
    headPassesMainRed: headPassesMainRed(mainChecks, head.required, head.checks),
  };
}

/**
 * Reads `mainChecksOf` for the default branch's tip `tipSha` (the tip the verdict judges the PR
 * against). Null (wait) with no tip or when a read fails; a failure is logged with `component`.
 */
export async function readMainChecks(
  host: Pick<CodeHost, "listRequiredChecks" | "listHeadChecks">,
  repo: string,
  branch: string,
  tipSha: string | null,
  component: string,
): Promise<MainChecks | null> {
  if (!tipSha) return null;
  try {
    // Only the required checks are read (AI-530): main's tip gathers hundreds of other runs.
    const required = await host.listRequiredChecks(repo, branch);
    const names = statusChecksOnly(required)
      .map((r) => r.name)
      .filter((n) => !REVIEW_CHECKS.includes(n));
    return mainChecksOf(required, await host.listHeadChecks(repo, tipSha, names));
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "default branch checks read failed",
        component,
        repo,
        error: errorText(err),
      }),
    );
    return null;
  }
}
