import {
  FAILURE_EVIDENCE_MAX,
  type BlockerKind,
  type BuildCheck,
  type FailureCause,
  type RunBlocker,
  type Run,
  type RunFailure,
  type RunStep,
} from "@andy/contracts";

/**
 * What a failed agent task left to classify (AI-653, ADR-0236). Every text field is the task's or
 * the executor's own words: untrusted data, only ever matched against fixed patterns.
 */
export interface FailureInput {
  step: RunStep;
  /** The run's error: the executor's or control plane's reason, when it gave one. */
  error?: string | null;
  /** The agent's report, or the executor's reason when the agent never reported. */
  summary?: string | null;
  /** The executor said it failed before the agent ran (ADR-0177). */
  platformFailure?: boolean;
  /** A build's own checks, from its result. */
  verification?: readonly Pick<BuildCheck, "command" | "passed" | "output">[];
  /** A sync or fix task's own outcome, e.g. `checks_failed`, `not_fixed`. */
  outcome?: string | null;
  /** The watchdog ended it at its deadline. */
  timedOut?: boolean;
  /** The blockers the task's result listed (AI-669): read before any pattern on its own words. */
  blockers?: readonly RunBlocker[];
  /**
   * AI-965: checkout paths the task runner's permission profile refused an edit on: its own
   * record (the result's permission denials), not the agent's words.
   */
  deniedEdits?: readonly string[];
}

/**
 * The cause each reported blocker kind stands for (AI-669, ADR-0241); `other` names none, so the
 * text patterns still decide.
 */
export const BLOCKER_CAUSE: Record<BlockerKind, FailureCause | null> = {
  sandbox_network: "sandbox_blocked",
  sandbox_path: "sandbox_blocked",
  missing_tool: "setup_failed",
  missing_credential: "setup_failed",
  other: null,
};

/** How a blocker kind reads for a person (AI-669). */
const BLOCKER_KIND_LABEL: Record<BlockerKind, string> = {
  sandbox_network: "Sandbox network",
  sandbox_path: "Sandbox path",
  missing_tool: "Missing tool",
  missing_credential: "Missing credential",
  other: "Other",
};

/** A blocker as one evidence line: "Sandbox network: proxy.golang.org refused". */
export const blockerLine = (b: RunBlocker) => `${BLOCKER_KIND_LABEL[b.kind]}: ${b.detail}`;

/** AI-1001: git refused the push because the branch moved while the task ran. */
const BRANCH_MOVED_PUSH =
  /git push failed[^\n]*(![ ]*[['"[]rejected[\]'"]|non-fast-forward|fetch first)/i;

/**
 * AI-1365: whether the run ended only because git refused its push after the branch moved
 * ("fetch first", "non-fast-forward"). A policy refusal (protected branch, hook, rule) never
 * matches: it names no moved branch.
 */
export function isBranchMovedPush(run: Pick<Run, "error" | "failure">): boolean {
  return (
    run.failure?.cause === "result_rejected" &&
    BRANCH_MOVED_PUSH.test(`${run.error ?? ""}\n${run.failure.evidence}`)
  );
}

/** AI-971: the PR was closed, merged or pushed to while a fix task ran (the publish job's words). */
const PR_MOVED = /PR was (closed or merged|pushed to) while the fix ran/i;

/** AI-1391: whether a fix's refused push says its PR moved on: a new head, closed or merged. */
export const saysPrMoved = (reason: string) =>
  PR_MOVED.test(reason) || BRANCH_MOVED_PUSH.test(reason);

/**
 * AI-1496: a publish refusal because the App's installation hasn't accepted workflows write
 * (ADR-0643, ADR-0744). Andy accepts it on GitHub; no platform fix can.
 */
export const WORKFLOWS_NOT_ACCEPTED = /hasn't accepted workflows write/i;

/**
 * AI-1496: whether a kept failure is that refusal. The cause is checked too: another cause's
 * evidence can be the agent's own words, which must never ask Andy to accept a permission.
 */
export function isWorkflowsRefusalFailure(
  failure: Pick<RunFailure, "cause" | "evidence"> | null | undefined,
): boolean {
  return failure?.cause === "result_rejected" && WORKFLOWS_NOT_ACCEPTED.test(failure.evidence);
}

/** AI-1496: whether the run was refused until Andy accepts that permission: a retry repeats it. */
export function isWorkflowsRefusal(run: Pick<Run, "error" | "failure">): boolean {
  return (
    run.failure?.cause === "result_rejected" &&
    WORKFLOWS_NOT_ACCEPTED.test(`${run.error ?? ""}\n${run.failure.evidence}`)
  );
}

/** AI-915: GitHub's own API limit, as GitHub words it. It clears by itself. */
export const GITHUB_API_LIMIT = /API rate limit exceeded|secondary rate limit/i;

/**
 * Causes that are the platform's fault, not the ticket's, when the executor itself says so: a
 * restart repeats the failure.
 */
export const PLATFORM_CAUSES: ReadonlySet<FailureCause> = new Set([
  "executor_limit",
  "sandbox_blocked",
]);

/** Each source is read up to this many characters, lines up to `MAX_LINE`: bounded work. */
const MAX_SOURCE = 20_000;
const MAX_LINE = 2_000;

/** The watchdog's deadline, or a job past its time limit, as the executor words it. */
const TIMEOUT = /passed its deadline|exceeded the maximum execution time/i;

/**
 * Fixed patterns, checked in order on every line; the first cause with a matching line wins.
 * `trusted`: matched only in the executor's or control plane's own reason, never in the agent's
 * report or check output, where ordinary words ("quota", "timed out") would misread a ticket's
 * own failure.
 */
/** AI-1003: a publish refusal of a protected path (`path: protected (glob)`). */
export const PROTECTED_PATH = /: protected \(/i;

const RULES: readonly {
  cause: FailureCause;
  pattern: RegExp;
  trusted?: true;
  /** The ticket's to fix: never the platform's, even when the executor wrote the report. */
  ticket?: true;
  /** AI-965: no PR: a refused edit, when there was one, is the real cause. */
  refusal?: true;
}[] = [
  // The control plane's own rejections first: their parentheses hold agent-chosen names (a
  // needed package, a result's issues) that any rule below could match ("permission denied").
  {
    cause: "setup_failed",
    pattern: /it needs packages (its plan didn't name|the repo doesn't have)/i,
    trusted: true,
  },
  // AI-965: only "no PR" can be a refused edit's doing; a rejected result, a missing plan, an
  // unpushed fix or unwired tools are their own causes, whatever edit was refused on the way.
  {
    cause: "result_rejected",
    pattern: /finished without opening a pull request/i,
    trusted: true,
    refusal: true,
  },
  {
    cause: "result_rejected",
    pattern:
      /its result was rejected|no plan was recorded|finished without pushing|aren't wired on this instance/i,
    trusted: true,
  },
  { cause: "timeout", pattern: TIMEOUT, trusted: true },
  // The executor's sandbox check reason, with the sandbox's own error text after the colon. The
  // fixed prefix decides, so words in that error ("quota", "not pushed") can't reclassify it.
  { cause: "sandbox_blocked", pattern: /^The sandbox check failed\b/, trusted: true },
  // GitHub's own API limit (AI-915): it clears by itself, so a restart helps. Before the publish
  // rule below, which would call "publish job failure ... API rate limit exceeded" the platform's.
  {
    cause: "quota",
    pattern: GITHUB_API_LIMIT,
    trusted: true,
  },
  // AI-1001: the branch moved while the task ran, so git refused the push. A fresh task, started
  // from the new head, publishes: not a platform limit, and not the ticket's fault.
  {
    cause: "result_rejected",
    pattern: BRANCH_MOVED_PUSH,
    trusted: true,
  },
  // AI-1344: GitHub refused the ref update ("remote rejected") with no permanent reason in the
  // text (a ref lock lost to a concurrent push, or a reason the log cut off). Nothing in the
  // ticket or the sandbox caused it, so a fresh task retries. A named policy refusal (workflow
  // permission, protected branch, hook, repository rule) stays an executor limit.
  {
    cause: "result_rejected",
    pattern:
      /git push failed(?![^\n]*(workflow|protected|declined|hook|GH\d+|rule violation|permission|denied))[^\n]*![ ]*[['"[]remote rejected[\]'"]/i,
    trusted: true,
  },
  // AI-971: the PR was closed, merged or pushed to while a fix task ran. A fresh task, started
  // from the PR's new head, answers there (or finds the PR gone): not a platform limit.
  {
    cause: "result_rejected",
    pattern: PR_MOVED,
    trusted: true,
  },
  // AI-1252: GitHub cancelled the publish job (a runner shutdown, a superseded run) and the
  // executor had no refusal of its own to quote: nothing was refused, so a fresh task publishes.
  // A cancelled job that names a refusal in parentheses still falls to `executor_limit`.
  {
    cause: "result_rejected",
    pattern: /publish job cancelled: the change was not pushed or no PR was opened\.$/i,
    trusted: true,
  },
  // AI-1003: a protected path (the kept paths in CODEOWNERS, `.github/`, `infra/`, ...) is the
  // ticket's to fix, not the platform's: no agent build may change it, so a fix ticket can't help.
  // AI-874: even after a refused edit (the profile denies the same paths): the ticket's scope.
  {
    cause: "result_rejected",
    pattern: PROTECTED_PATH,
    trusted: true,
    ticket: true,
  },
  // AI-1496: the App lacks a permission only Andy can accept: a fix ticket can't help.
  {
    cause: "result_rejected",
    pattern: WORKFLOWS_NOT_ACCEPTED,
    trusted: true,
    ticket: true,
  },
  {
    cause: "executor_limit",
    pattern:
      /the cap is \d+|change is \d+ bytes|publish job (failure|cancelled)|change was not pushed|conflict markers left|publish refused|refused the change|more than \d+ (changed |deleted )?(files|paths)/i,
  },
  // The provider's own phrases, wherever they show.
  {
    cause: "quota",
    pattern:
      /usage limit reached|\b429 too many requests\b|rate_limit_error|credit balance is too low|error_max_budget_usd|overloaded_error/i,
  },
  // Looser words only from the executor or control plane.
  {
    cause: "quota",
    pattern: /usage limit|rate[ -]?limit|\bHTTP 429\b|quota|budget (exceeded|reached)/i,
    trusted: true,
  },
  {
    cause: "turn_limit",
    pattern:
      /error_max_turns|max(imum)?[ -]turns (reached|exceeded)|turns, exceeding the configured maximum/i,
  },
  {
    cause: "sandbox_blocked",
    pattern:
      /sandbox (check )?failed|(blocked|denied) by the sandbox|sandbox (blocked|denied)|\bEACCES\b|\bEPERM\b|\bEROFS\b|permission denied|operation not permitted|read-only file system|not (on|in) the allow ?list|blocked by (the )?(network|proxy|allow ?list)|could not resolve host|\bENOTFOUND\b|CONNECT tunnel failed/i,
  },
  {
    cause: "setup_failed",
    pattern:
      /executor could not start|executor setup failed|couldn't install the packages|could not be applied to the checkout|agent did not run/i,
  },
];

/** One line, whitespace collapsed, cut to what the run keeps. */
export function evidenceLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > FAILURE_EVIDENCE_MAX ? `${line.slice(0, FAILURE_EVIDENCE_MAX - 1)}…` : line;
}

function linesOf(text: string | null | undefined): string[] {
  return (text ?? "")
    .slice(0, MAX_SOURCE)
    .split("\n")
    .map((l) => l.slice(0, MAX_LINE).trim())
    .filter((l) => l !== "");
}

/** Paths a refused-edit evidence line names; the rest are counted. */
const DENIED_NAMED = 3;

/**
 * AI-965: the evidence for refused edits, sorted so the same paths on another ticket give the
 * same line (and so the same platform fix signature): "Sandbox path: the sandbox refused edits
 * to AGENTS.md". The task runner's permission profile refused them; "sandbox" is the shown term.
 */
function deniedLine(paths: readonly string[]): string {
  const sorted = [...new Set(paths)].sort();
  const named = sorted.slice(0, DENIED_NAMED).join(", ");
  const more = sorted.length - DENIED_NAMED;
  return `Sandbox path: the sandbox refused edits to ${named}${more > 0 ? ` and ${more} more` : ""}`;
}

function result(cause: FailureCause, evidence: string, platform = false): RunFailure {
  return { cause, evidence: evidenceLine(evidence), platform };
}

/** The first matching rule's cause in `lines`, with the line; `trusted` rules only when trusted. */
function matchRules(lines: readonly string[], trusted: boolean) {
  for (const rule of RULES) {
    if (rule.trusted && !trusted) continue;
    const hit = lines.find((l) => rule.pattern.test(l));
    if (hit) {
      return {
        cause: rule.cause,
        hit,
        ticket: rule.ticket === true,
        refusal: rule.refusal === true,
      };
    }
  }
  return null;
}

/**
 * The cause of a failed agent task, by fixed rules (AI-653, ADR-0236): no model call. The order:
 * the watchdog's deadline, then the executor's or control plane's reason
 * (`error`, and the report when the executor wrote it: `platformFailure`; its own rejections before the looser words, since their parentheses can hold agent-chosen names), the agent's report
 * (`summary`) and the build's failed checks' output, each source in turn against the rules; a
 * failed check with no rule matching is `checks_failed`. Only the executor's own words, or its
 * `platformFailure`, make a cause the platform's fault: the agent's words are hints, so a
 * restart stays offered whatever they say.
 *
 * AI-669 (ADR-0241): the blockers the task reported come right after the executor's reason and
 * before any pattern on the agent's words; the first blocker whose kind names a cause decides it
 * and is kept on the failure. A blocker is the agent's word too: it never makes the cause the
 * platform's on its own.
 *
 * AI-965: edits the task runner refused (`deniedEdits`) come right after the executor's reason,
 * and outrank its "no PR" rejection: `sandbox_blocked`, the platform's.
 *
 * AI-1323: a reported blocker that names a cause outranks the "no PR" rejection too, as the
 * agent's word (not the platform's): a build the sandbox kept from github.com is sandbox blocked.
 */
export function classifyFailure(input: FailureInput): RunFailure {
  const before = input.platformFailure === true;
  const failed = (input.verification ?? []).filter((c) => !c.passed);
  const checkLines = failed.flatMap((c) => linesOf(c.output).map((l) => `${c.command}: ${l}`));
  // The executor writes the report itself when it failed before the agent ran.
  const trusted = [...linesOf(input.error), ...(before ? linesOf(input.summary) : [])];
  // The agent's own words: its report (unless the executor wrote it) and its failed checks.
  const hints = [before ? [] : linesOf(input.summary), checkLines];
  const lines = [trusted, ...hints].flat();
  if (input.timedOut) {
    return result("timeout", trusted.find((l) => TIMEOUT.test(l)) ?? "passed its deadline");
  }
  const own = matchRules(trusted, true);
  // AI-965: a build that opened no PR after the task
  // runner refused an edit failed on the sandbox's deny list: the platform's, since a restart is
  // refused the same way. Only with the executor's own no-PR line, and the
  // runner's own record, never the agent's words (ADR-0241).
  const denied = input.deniedEdits ?? [];
  if (input.step === "build" && denied.length > 0 && own?.refusal) {
    return result("sandbox_blocked", deniedLine(denied), true);
  }
  // AI-1323: a build that opened no PR and reported a blocker naming a cause (MEDI-245: github.com
  // refused) failed on that blocker, not on a rejected result. Still the agent's word: never the
  // platform's on its own (ADR-0241).
  const reported = (input.blockers ?? []).find((b) => BLOCKER_CAUSE[b.kind] !== null);
  if (input.step === "build" && own?.refusal && reported) {
    const cause = BLOCKER_CAUSE[reported.kind] ?? "unknown";
    return { ...result(cause, blockerLine(reported), before), blocker: reported };
  }
  if (own) {
    const platform = !own.ticket && (before || PLATFORM_CAUSES.has(own.cause));
    return result(own.cause, own.hit, platform);
  }
  for (const blocker of input.blockers ?? []) {
    const cause = BLOCKER_CAUSE[blocker.kind];
    if (cause) return { ...result(cause, blockerLine(blocker), before), blocker };
  }
  for (const source of hints) {
    const hit = matchRules(source, false);
    if (hit) return result(hit.cause, hit.hit, before);
  }
  if (before)
    return result("setup_failed", lines[0] ?? "the platform failed before the agent ran", true);
  const first = failed[0];
  if (first) {
    const tail = linesOf(first.output).at(-1);
    return result("checks_failed", tail ? `${first.command}: ${tail}` : `${first.command} failed`);
  }
  if (input.outcome === "checks_failed" || input.outcome === "not_fixed") {
    return result("checks_failed", lines[0] ?? `the ${input.step} task left checks failing`);
  }
  const other = input.blockers?.[0];
  if (other) return { ...result("unknown", blockerLine(other)), blocker: other };
  return result("unknown", lines[0] ?? `the ${input.step} task failed without a reason`);
}
