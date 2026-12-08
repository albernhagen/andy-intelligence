import {
  PROPOSAL_IMPACT_LIMITS,
  pullKey,
  type FindingImpact,
  type FindingSeverity,
  type FindingTaskImpact,
  type ReviewFinding,
  type Run,
  type TaskImpact,
} from "@andy/contracts";
import { BASELINE_FILES } from "./setup-checklist";
import { pullRequestRef } from "./waiting-merges";

/**
 * A config proposal's measured impact (AI-631): how widespread the problem is, how often it held
 * a PR, and what it cost, so Andy can judge it and fix it at the root. Built only from numbers
 * and fixed text: agent-written finding text never reaches `problem`; file paths are flattened.
 */

/** Severities that fail a review check (`scripts/review-gate.mjs` `blocking` per role). */
export const BLOCKING_SEVERITIES: readonly FindingSeverity[] = [
  "critical",
  "high",
  "blocker",
  "should-fix",
];

/** What each finding kind means, in plain words (kinds: `scripts/review-gate.mjs`). */
export const KIND_MEANING: Readonly<Record<string, string>> = {
  "logic-error": "code that does the wrong thing",
  "edge-case": "unhandled edge cases",
  "missing-test": "changes without tests",
  "missing-docs": "docs not updated with the change",
  "contract-drift": "code out of step with its schemas or ports",
  "spec-gap": "changes that miss part of the ticket",
  unbounded: "reads, loops or spend with no cap",
  injection: "untrusted input reaching a query, shell or prompt",
  authz: "missing or wrong permission checks",
  "secret-exposure": "secrets that could leak",
  "unsafe-workflow": "unsafe CI workflows",
  dependency: "risky dependencies",
  concurrency: "races and concurrency bugs",
};

/**
 * Kinds too broad for a rule to change what agents do ("avoid logic errors"): recommended for
 * rejection; their examples are fixed where they are.
 */
export const GENERIC_KINDS: ReadonlySet<string> = new Set([
  "logic-error",
  "edge-case",
  "spec-gap",
  "other",
]);

/**
 * A specific, checkable rule per kind (AI-631), used as the proposed rule instead of "check for
 * this kind". Fixed text; kinds without one keep the generic sentence.
 */
export const KIND_RULE: Readonly<Record<string, string>> = {
  "missing-test":
    "Every changed branch of domain logic gets a test, the error path included, before the PR opens.",
  "missing-docs":
    "Update the docs the change touches (README, feature file, runbook, architecture topic) in the same PR.",
  "contract-drift":
    "Change the schema or port first, then every adapter and fake, and run the shared contract suite.",
  unbounded:
    "Cap every read before fanning out: a request or job that reads every source, project or row needs a limit, a cache or a cap check first, and text built from stored data must stay under its maximum.",
  injection:
    "Treat every value from a PR, issue, web page or model as data: never put it into a shell command, query or prompt instruction unescaped.",
  authz:
    "Check the caller's access on every project you read or write, including lists, counts and writes into another project, not only the project in the request.",
  "secret-exposure":
    "Never log, return or write a secret or token; read it where it is used and keep it out of errors.",
  "unsafe-workflow":
    "Workflows: least permissions, SHA-pinned actions, no pull_request_target, and no untrusted text in run steps.",
  dependency:
    "Add a dependency only when the ticket needs it, pinned, and name it in the PR description.",
  concurrency:
    "Make every read-then-write on shared state a transaction or a conditional write; assume two instances run it at once.",
};

/** The rule for a kind with no specific one (AI-631). */
export const GENERIC_RULE =
  "Before opening a PR, check the change for this kind of problem and fix it first.";

/** The rule a finding proposal adds for `kind`: its specific one, else the generic sentence. */
export function findingRule(kind: string): string {
  return (Object.hasOwn(KIND_RULE, kind) ? KIND_RULE[kind] : undefined) ?? GENERIC_RULE;
}

/**
 * One source repeating, not a pattern (AI-680): when at least this share of a kind's findings
 * are on one file, a rule for every agent won't help; that file (or the ticket behind it) is
 * what to fix.
 */
export const ONE_SOURCE_SHARE = 0.8;

const URL_CHARS = /[^A-Za-z0-9._/-]/g;
const flatFile = (f: string) =>
  f.replace(URL_CHARS, "_").slice(0, PROPOSAL_IMPACT_LIMITS.fileChars);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);
const money = (usd: number) => `$${usd.toFixed(2)}`;

function sumOrNull(values: readonly (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) * 100) / 100;
}

function span(times: readonly string[], fallback: string): { firstSeen: string; lastSeen: string } {
  const sorted = [...times].sort((a, b) => Date.parse(a) - Date.parse(b));
  return { firstSeen: sorted[0] ?? fallback, lastSeen: sorted.at(-1) ?? fallback };
}

/** The agent tasks whose PR link names one of `pulls` (`repo#number`); null when none does. */
export function tasksOnPulls(
  pulls: ReadonlySet<string>,
  runs: readonly Run[],
): FindingTaskImpact | null {
  const matched = runs.filter((r) => {
    const ref = r.links.pullRequest ? pullRequestRef(r.links.pullRequest) : null;
    return ref !== null && pulls.has(pullKey({ repo: ref.repo, pullNumber: ref.number }));
  });
  if (matched.length === 0) return null;
  return {
    tasks: matched.length,
    failedReviewRounds: matched.reduce((n, r) => n + (r.metrics?.reviewFailures.length ?? 0), 0),
    ciRedFirstTry: matched.filter((r) => r.metrics?.ciGreenFirstTry === false).length,
    reworks: matched.reduce((n, r) => n + (r.metrics?.reworks ?? 0), 0),
    costUsd: sumOrNull(matched.map((r) => r.costUsd)),
  };
}

/**
 * The impact of one finding kind: `ofKind` are its counted findings (the project's, after Andy's
 * last decision), `pullsWithFindings` the distinct PRs with any finding in the window, `runs` the
 * project's ended agent tasks the sweep read (empty when none are wired).
 */
export function findingImpact(
  kind: string,
  ofKind: readonly ReviewFinding[],
  pullsWithFindings: number,
  runs: readonly Run[],
): FindingImpact {
  const pulls = new Set(ofKind.map((f) => pullKey(f)));
  const blocking = ofKind.filter((f) => BLOCKING_SEVERITIES.includes(f.severity));
  const severities: Partial<Record<FindingSeverity, number>> = {};
  for (const f of ofKind) severities[f.severity] = (severities[f.severity] ?? 0) + 1;
  const perFile = new Map<string, number>();
  for (const f of ofKind) {
    if (f.file) perFile.set(f.file, (perFile.get(f.file) ?? 0) + 1);
  }
  const ranked = [...perFile.entries()].sort(([fa, a], [fb, b]) => b - a || fa.localeCompare(fb));
  const files = ranked.slice(0, PROPOSAL_IMPACT_LIMITS.files).map(([f]) => flatFile(f));
  const impact = {
    pulls: pulls.size,
    pullsWithFindings: Math.max(pullsWithFindings, pulls.size),
    findings: ofKind.length,
    blockingFindings: blocking.length,
    blockingPulls: new Set(blocking.map((f) => pullKey(f))).size,
    severities,
    files,
    ...span(
      ofKind.map((f) => f.recordedAt),
      ofKind[0]?.recordedAt ?? new Date(0).toISOString(),
    ),
    tasks: tasksOnPulls(pulls, runs),
  };
  return {
    problem: findingProblem(kind, impact),
    ...impact,
    recommendation:
      oneSourceRecommendation(ranked[0], ofKind.length) ??
      oneTicketRecommendation(pulls, runs, ofKind.length) ??
      findingRecommendation(kind, impact.blockingPulls),
  };
}

/**
 * Reject when one file holds most of the findings (AI-680): the same file flagged again and
 * again is one source to fix, not a habit a rule can change. A baseline-managed file is the
 * platform's to fix: the project can't change it.
 */
export function oneSourceRecommendation(
  top: readonly [string, number] | undefined,
  findings: number,
): FindingImpact["recommendation"] | null {
  if (!top || findings < 3 || top[1] / findings < ONE_SOURCE_SHARE) return null;
  const [file, n] = top;
  const share = `${n} of ${plural(findings, "finding")} are on \`${flatFile(file)}\``;
  const baseline = (BASELINE_FILES as readonly string[]).includes(file);
  return {
    verdict: "reject",
    why: baseline
      ? `One file repeating, not a pattern: ${share}, a platform baseline file the project can't change. A rule here won't fix it; fix the file in the platform (project AI).`
      : `One file repeating, not a pattern: ${share}. A rule for every agent won't fix it; fix that file, or the ticket that keeps changing it.`,
  };
}

/** Reject when every PR's agent tasks were on one ticket (AI-680): one ticket retrying. */
export function oneTicketRecommendation(
  pulls: ReadonlySet<string>,
  runs: readonly Run[],
  findings: number,
): FindingImpact["recommendation"] | null {
  if (pulls.size < 2) return null;
  const ticketByPull = new Map<string, string>();
  for (const r of runs) {
    const ref = r.links.pullRequest ? pullRequestRef(r.links.pullRequest) : null;
    if (!ref || !r.ticketId) continue;
    const key = pullKey({ repo: ref.repo, pullNumber: ref.number });
    if (pulls.has(key)) ticketByPull.set(key, r.ticketId);
  }
  if (ticketByPull.size < pulls.size || new Set(ticketByPull.values()).size !== 1) return null;
  return {
    verdict: "reject",
    why: `One ticket retrying, not a pattern: all ${plural(findings, "finding")} came from one ticket's PRs. A rule for every agent won't fix it; fix or cancel that ticket.`,
  };
}

/** Accept a specific kind (its rule can prevent it); reject a generic one. */
export function findingRecommendation(
  kind: string,
  blockingPulls: number,
): FindingImpact["recommendation"] {
  if (GENERIC_KINDS.has(kind)) {
    return {
      verdict: "reject",
      why: "Too generic: a rule to avoid this kind of problem won't change what agents do. Fix the examples where they are; it comes back only if it repeats on 3 new PRs.",
    };
  }
  const held = blockingPulls > 0 ? ` It held ${plural(blockingPulls, "PR")} in review.` : "";
  return {
    verdict: "accept",
    why: `A specific rule can prevent it: agents check for it before the PR opens.${held}`,
  };
}

/** One plain statement of the problem, from the numbers only. */
export function findingProblem(
  kind: string,
  i: Omit<FindingImpact, "problem" | "recommendation">,
): string {
  const meaning = Object.hasOwn(KIND_MEANING, kind) ? KIND_MEANING[kind] : undefined;
  const what = meaning ? `\`${kind}\` (${meaning})` : `\`${kind}\``;
  const parts = [
    `PR reviews flagged ${what} ${plural(i.findings, "time")} on ${i.pulls} of the ${i.pullsWithFindings} recent PRs with review findings (${pct(i.pulls, i.pullsWithFindings)}%).`,
    i.blockingPulls > 0
      ? `${plural(i.blockingPulls, "PR was", "PRs were")} held by a blocking finding.`
      : "None blocked a PR.",
  ];
  const t = i.tasks;
  if (t) {
    const cost = [
      t.failedReviewRounds > 0 ? plural(t.failedReviewRounds, "failed review round") : null,
      t.ciRedFirstTry > 0 ? `${t.ciRedFirstTry} red first CI` : null,
      t.reworks > 0 ? plural(t.reworks, "rework") : null,
    ].filter((p) => p !== null);
    const spend = t.costUsd !== null ? `, ${money(t.costUsd)} of agent time` : "";
    parts.push(
      `Agent tasks on these PRs: ${cost.length > 0 ? cost.join(", ") : "no extra rounds"}${spend}.`,
    );
  }
  return parts.join(" ").slice(0, PROPOSAL_IMPACT_LIMITS.problem);
}

/**
 * The impact of one task cause: `tasks` have it; `stepTasks` is how many ended tasks of the same
 * step the sweep read; `ticketIds` the tickets the tasks were on.
 */
export function taskImpact(
  step: string,
  what: string,
  tasks: readonly Run[],
  stepTasks: number,
  ticketIds: readonly string[],
  windowDays: number,
): TaskImpact {
  const ms = tasks.flatMap((r) =>
    r.startedAt && r.endedAt ? [Date.parse(r.endedAt) - Date.parse(r.startedAt)] : [],
  );
  const hours =
    ms.length === 0
      ? null
      : Math.round((ms.reduce((a, b) => a + Math.max(0, b), 0) / 36e5) * 10) / 10;
  const impact = {
    tasks: tasks.length,
    stepTasks: Math.max(stepTasks, tasks.length),
    tickets: new Set(ticketIds).size,
    costUsd: sumOrNull(tasks.map((r) => r.costUsd)),
    hours,
    windowDays,
    ...span(
      tasks.flatMap((r) => (r.endedAt ? [r.endedAt] : [])),
      new Date(0).toISOString(),
    ),
  };
  const spent = [
    impact.costUsd !== null ? money(impact.costUsd) : null,
    impact.hours !== null ? plural(impact.hours, "hour") : null,
  ].filter((p) => p !== null);
  const problem = [
    `${impact.tasks} of the last ${impact.stepTasks} ${step} agent tasks (${pct(impact.tasks, impact.stepTasks)}%) ${what}, on ${plural(impact.tickets, "ticket")} in ${windowDays} days.`,
    spent.length > 0 ? `Those tasks used ${spent.join(" and ")}.` : "",
  ]
    .join(" ")
    .trim()
    .slice(0, PROPOSAL_IMPACT_LIMITS.problem);
  return {
    problem,
    ...impact,
    recommendation:
      impact.tickets === 1 && impact.tasks > 1 && ticketIds.length === tasks.length
        ? {
            verdict: "reject",
            // Every task names a ticket: a ticketless task could be from anywhere.
            why: `One ticket retrying, not a pattern: all ${impact.tasks} tasks were on one ticket. A rule for every agent won't fix it; fix or cancel that ticket.`,
          }
        : {
            verdict: "accept",
            why: "A fixed rule for a measured cause; it comes back only if the cause repeats on 3 new tasks after you decide.",
          },
  };
}
