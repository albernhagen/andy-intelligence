import {
  FAILURE_EVIDENCE_MAX,
  type BuildCheck,
  type FailureCause,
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
  /** A local task's runner went away. */
  lost?: boolean;
}

/** Causes where the platform, not the ticket, is at fault: a restart repeats the failure. */
export const PLATFORM_CAUSES: ReadonlySet<FailureCause> = new Set([
  "executor_limit",
  "sandbox_blocked",
]);

/** Each source is read up to this many characters, lines up to `MAX_LINE`: bounded work. */
const MAX_SOURCE = 20_000;
const MAX_LINE = 2_000;

/** The watchdog's deadline, as the timeout rule matches it. */
const TIMEOUT =
  /passed its deadline|timed out|exceeded the maximum execution time|\btimeout\b.*\bexceeded\b/i;

/** Fixed patterns, checked in order on every line; the first cause with a matching line wins. */
const RULES: readonly { cause: FailureCause; pattern: RegExp }[] = [
  { cause: "timeout", pattern: TIMEOUT },
  {
    cause: "executor_limit",
    pattern:
      /the cap is \d+|change is \d+ bytes|publish job (failure|cancelled)|change was not pushed|: protected \(|conflict markers left|publish refused|refused the change|more than \d+ (changed |deleted )?(files|paths)/i,
  },
  {
    cause: "quota",
    pattern:
      /usage limit|rate[ -]?limit|\bHTTP 429\b|\b429 too many|quota|credit balance is too low|error_max_budget_usd|budget (exceeded|reached)|overloaded_error/i,
  },
  { cause: "turn_limit", pattern: /error_max_turns|max(imum)?[ -]turns (reached|exceeded)/i },
  {
    cause: "sandbox_blocked",
    pattern:
      /sandbox|\bEACCES\b|\bEPERM\b|\bEROFS\b|permission denied|operation not permitted|read-only file system|not (on|in) the allow ?list|blocked by (the )?(network|proxy|allow ?list)|could not resolve host|\bENOTFOUND\b|CONNECT tunnel failed/i,
  },
  {
    cause: "setup_failed",
    pattern:
      /executor could not start|executor setup failed|couldn't install the packages|could not be applied to the checkout|agent did not run/i,
  },
  {
    cause: "result_rejected",
    pattern:
      /its result was rejected|no plan was recorded|finished without (opening a pull request|pushing)|aren't wired on this instance/i,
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

function result(cause: FailureCause, evidence: string, platform = false): RunFailure {
  return {
    cause,
    evidence: evidenceLine(evidence),
    platform: platform || PLATFORM_CAUSES.has(cause),
  };
}

/**
 * The cause of a failed agent task, by fixed rules (AI-653, ADR-0236): no model call. The order:
 * a lost runner, the watchdog's deadline, then the executor's reason (`error`), the report
 * (`summary`) and the build's failed checks' output, each source in turn against the rules above; a
 * failed check with no rule matching is `checks_failed`. A failure the executor marked as before
 * the agent ran stays the platform's whatever matched.
 */
export function classifyFailure(input: FailureInput): RunFailure {
  const platform = input.platformFailure === true;
  if (input.lost) return result("runner_lost", input.error ?? "the runner went away");
  const failed = (input.verification ?? []).filter((c) => !c.passed);
  const checkLines = failed.flatMap((c) => linesOf(c.output).map((l) => `${c.command}: ${l}`));
  // Source by source: the executor's own reason outranks the agent's words, then the checks.
  const sources = [linesOf(input.error), linesOf(input.summary), checkLines];
  const lines = sources.flat();
  if (input.timedOut) {
    return result("timeout", lines.find((l) => TIMEOUT.test(l)) ?? "passed its deadline");
  }
  for (const source of sources) {
    for (const rule of RULES) {
      const hit = source.find((l) => rule.pattern.test(l));
      if (hit) return result(rule.cause, hit, platform);
    }
  }
  if (platform)
    return result("setup_failed", lines[0] ?? "the executor failed before the agent ran", true);
  const first = failed[0];
  if (first) {
    const tail = linesOf(first.output).at(-1);
    return result("checks_failed", tail ? `${first.command}: ${tail}` : `${first.command} failed`);
  }
  if (input.outcome === "checks_failed" || input.outcome === "not_fixed") {
    return result("checks_failed", lines[0] ?? `the ${input.step} task left checks failing`);
  }
  return result("unknown", lines[0] ?? `the ${input.step} task failed without a reason`);
}
