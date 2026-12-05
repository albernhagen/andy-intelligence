import {
  NEEDS_YOU_NOTE_MAX,
  NEEDS_YOU_REASON_MAX,
  PullRequestLink,
  type NeedsYouCause,
  type NeedsYouReason,
  type Run,
  type RunNeedsYouReason,
  type RunStep,
  type SystemNeedsYouReason,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Why a ticket waits on Andy, and what to do: a failed agent task (AI-444, ADR-0177) or a system
 * flag (AI-473, ADR-0189). One set of words for the ticket page, the inbox, the Needs-you email
 * and MCP `status` / `list_needs_me`.
 */
export interface NeedsYouAdvice {
  kind: NeedsYouReason["kind"];
  /** What made the system flag it; null for a failed task. */
  cause: NeedsYouCause | null;
  /** The platform failed before the agent ran: starting the task again won't help. */
  platform: boolean;
  /** "The build task failed": what happened, without the task's own reason. */
  headline: string;
  /**
   * The task's own reason, or the system's note. Untrusted text: plain text only. Empty when
   * there is none.
   */
  reason: string;
  /** What Andy does next, one sentence. */
  nextStep: string;
  /** The move that settles it, offered as a button: `done` (out of Verifying). */
  move: "done" | null;
  /** The failed task's step and id; null for a system flag. */
  step: RunStep | null;
  runId: string | null;
  logUrl: string | null;
}

const HEADLINE: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `The ${step} task failed`,
  platform_failed: (step) => `The platform failed before the ${step} agent ran`,
  task_lost: (step) => `The local ${step} task was lost`,
};

const NEXT_STEP: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `Check the task's log, then start the ${step} task again.`,
  platform_failed: () =>
    "Not your ticket's fault: the platform needs a fix. Starting the task again won't help until it is fixed.",
  task_lost: () =>
    "Start it again once the runner is back, set the ticket's executor to actions, or take it over.",
};

/** A system flag's headline and next step, by cause (ADR-0189). */
export const CAUSE_ADVICE: Record<NeedsYouCause, { headline: string; nextStep: string }> = {
  questions: {
    headline: "Questions wait for your answer",
    nextStep: "Answer them on the ticket or in the inbox.",
  },
  plan_review: {
    headline: "A plan waits for your approval",
    nextStep: "Approve or reject the plan on the ticket.",
  },
  not_ready: {
    headline: "The ticket isn't ready to build",
    nextStep:
      "Fill what the Definition of Ready misses on the ticket, then move it to Ready or run refine again.",
  },
  verifying_stuck: {
    headline: "Stuck in Verifying for over 2 hours",
    nextStep:
      "Check the deploy and the verify task. If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
  verifying_moved_by_hand: {
    headline: "Moved to Verifying by hand, so no verify task checks it",
    nextStep:
      "If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
  verify_failed: {
    headline: "The verify task failed it",
    nextStep:
      "Read the verify report on the timeline, then start a build to fix it, or move the ticket by hand.",
  },
  verify_cap: {
    headline: "Verify tasks ended without a verdict",
    nextStep: "Check the change by hand, then move the ticket to Done or back to In progress.",
  },
  deploy_failed: {
    headline: "The deploy of its change failed",
    nextStep:
      "Check the deploy workflow's run, then fix and merge again, or move the ticket by hand.",
  },
  refine_cap: {
    headline: "Refine gave up on this ticket",
    nextStep: "Finish the ticket's fields by hand, then clear Needs-you.",
  },
  build_cap: {
    headline: "Building gave up on this ticket",
    nextStep: "Finish the ticket by hand, or fix what the note names and start it again.",
  },
  start_failed: {
    headline: "A task couldn't start",
    nextStep:
      "Fix what the note names (often the routing in Settings or the ticket's model pin), then start the task again from the ticket.",
  },
  fix_cap: {
    headline: "CI fix tasks are used up for this PR",
    nextStep: "Fix the PR's branch by hand, or close the PR.",
  },
  sync_cap: {
    headline: "Sync tasks are used up for today",
    nextStep: "Merge main into the PR by hand, or wait 24 hours for the next sync.",
  },
  pr_closed: {
    headline: "Its PR was closed without merging",
    nextStep: "Start a build again, move the ticket back to Backlog, or cancel it.",
  },
  merge_hold: {
    headline: "Its PR is one only you merge",
    nextStep: "Review the PR, then merge it yourself or send it back.",
  },
  merge_failed: {
    headline: "Its PR couldn't merge",
    nextStep: "Read the note, then merge again once the PR is clean, or merge it yourself.",
  },
  plan_rejected: {
    headline: "You rejected its plan",
    nextStep: "Start the plan task again, or take the ticket over.",
  },
  epic_sync: {
    headline: "The epic's stage couldn't follow its tickets",
    nextStep: "Its next ticket change retries; or run the fix-up (runbook epic-state-fixup.md).",
  },
  night_skipped: {
    headline: "Left over from a night launch",
    nextStep: "Build it by hand once what it waits on is done, or launch again.",
  },
  night_report: {
    headline: "A night launch ended",
    nextStep: "Read the morning report on the timeline, then merge or rework its PR.",
  },
  todo: {
    headline: "A step for you",
    nextStep: "Follow the steps in the ticket's description, then move it to Done.",
  },
};

const MOVES_TO_DONE: ReadonlySet<NeedsYouCause> = new Set([
  "verifying_stuck",
  "verifying_moved_by_hand",
  "verify_cap",
]);

/**
 * The advice for a flagged ticket; null when it isn't flagged or nothing explains it. A flagged
 * ticket in Verifying with no stored reason (flagged by hand, or before ADR-0189) gets the
 * Verifying next step and Move to Done, without claiming how long it has waited.
 */
export function needsYouAdvice(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason"> & Partial<Pick<Ticket, "stage">>,
): NeedsYouAdvice | null {
  if (!ticket.needsAttention) return null;
  const r = ticket.needsYouReason;
  if (!r) {
    if (ticket.stage !== "verifying") return null;
    return {
      ...systemAdvice({ kind: "system", cause: "verifying_stuck", note: "", at: "" }),
      headline: "Flagged for you while in Verifying",
    };
  }
  if (r.kind === "system") return systemAdvice(r);
  return {
    kind: r.kind,
    cause: null,
    platform: r.kind === "platform_failed",
    headline: HEADLINE[r.kind](r.step),
    reason: r.reason,
    nextStep: NEXT_STEP[r.kind](r.step),
    move: null,
    step: r.step,
    runId: r.runId,
    logUrl: r.logUrl,
  };
}

function systemAdvice(r: Omit<SystemNeedsYouReason, "note"> & { note: string }): NeedsYouAdvice {
  const words = CAUSE_ADVICE[r.cause];
  return {
    kind: "system",
    cause: r.cause,
    platform: false,
    headline: words.headline,
    reason: r.note,
    nextStep: words.nextStep,
    move: MOVES_TO_DONE.has(r.cause) ? "done" : null,
    step: r.run?.step ?? null,
    runId: r.run?.id ?? null,
    logUrl: null,
  };
}

/** A place Andy settles a Needs-you flag (AI-505): a label and an https URL. */
export interface NeedsYouLink {
  label: string;
  url: string;
}

/** Causes settled on the ticket's pull request: its link leads the box. */
const PR_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "merge_failed",
  "merge_hold",
  "fix_cap",
  "sync_cap",
  "pr_closed",
  "night_report",
]);

/** Whether its links need the ticket's PR: read the history only then. */
export function adviceNeedsPr(advice: NeedsYouAdvice): boolean {
  return advice.cause !== null && PR_CAUSES.has(advice.cause);
}

/**
 * Where Andy settles it (AI-505): the ticket's PR for a cause that lives on the PR, then the
 * failed task's log. `pr`: the ticket's newest linked PR (`linkedPullRequest`), or null.
 */
export function needsYouLinks(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouLink[] {
  const links: NeedsYouLink[] = [];
  if (pr && adviceNeedsPr(advice)) {
    links.push({ label: `Open PR #${pr.number}`, url: pr.url });
  }
  if (advice.logUrl?.startsWith("https://")) links.push({ label: "Task log", url: advice.logUrl });
  return links;
}

/** A pull request page on github.com; group 1 is `owner/repo`. */
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/\d+$/;

/**
 * The ticket's newest linked PR, any state, when its URL is a pull request page in one of the
 * project's repos (`owner/repo`, any case): the URL comes from a webhook, so it is checked.
 */
export function linkedPullRequest(
  events: readonly TicketEvent[],
  repos: readonly string[],
): { number: number; url: string; state: PullRequestLink["state"] } | null {
  const e = events.findLast((e) => e.kind === "pr_linked");
  const pr = PullRequestLink.safeParse(e?.data);
  if (!pr.success) return null;
  const repo = PR_URL.exec(pr.data.url)?.[1]?.toLowerCase();
  if (!repo || !repos.some((r) => r.toLowerCase() === repo)) return null;
  return { number: pr.data.number, url: pr.data.url, state: pr.data.state };
}

/** "The build task failed: <reason>": the advice on one line (status line, inbox row). */
export function adviceLine(advice: NeedsYouAdvice): string {
  // A system note repeats its headline in longer words: the headline alone reads cleaner.
  if (advice.kind === "system") return advice.headline;
  return advice.reason ? `${advice.headline}: ${advice.reason}` : advice.headline;
}

/** The first non-empty line of the task's own words, cut to what the ticket stores. */
export function failureReason(text: string | null | undefined): string {
  const line =
    (text ?? "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return line.length > NEEDS_YOU_REASON_MAX ? `${line.slice(0, NEEDS_YOU_REASON_MAX - 1)}…` : line;
}

/** The reason a failed run leaves on its ticket. `said`: the task's own words. */
export function needsYouReasonOf(
  run: Pick<Run, "id" | "step" | "links">,
  kind: RunNeedsYouReason["kind"],
  said: string | null | undefined,
  at: Date,
): RunNeedsYouReason {
  const log = run.links.executorRun;
  return {
    kind,
    step: run.step,
    runId: run.id,
    reason: failureReason(said),
    logUrl: log && log.startsWith("https://") ? log : null,
    at: at.toISOString(),
  };
}

/** Why the system flags a ticket (ADR-0189): its cause and the note that says what to do. */
export interface FlagWhy {
  cause: NeedsYouCause;
  note: string;
  /** The agent task it is about: the Needs-you box links it by its step (AI-542). */
  run?: { id: string; step: RunStep };
}

/**
 * The flag fields for "open questions or held gaps wait" (ADR-0189): flagged with the questions
 * as the reason, or cleared.
 */
export function questionsFlag(
  waiting: boolean,
  at: Date,
): { needsAttention: true; needsYouReason: SystemNeedsYouReason } | { needsAttention: false } {
  return waiting
    ? { needsAttention: true, needsYouReason: questionsReason(at) }
    : { needsAttention: false };
}

/** The reason open questions leave: the questions are the ask. */
export function questionsReason(at: Date): SystemNeedsYouReason {
  return systemReasonOf("questions", "Questions wait for your answer.", at);
}

/** A system flag's stored reason (ADR-0189): the note without a leading "Needs you: ", cut. */
export function systemReasonOf(
  cause: NeedsYouCause,
  note: string,
  at: Date,
  run?: FlagWhy["run"],
): SystemNeedsYouReason {
  const text = note.replace(/^Needs you:\s*/i, "").trim() || CAUSE_ADVICE[cause].headline;
  return {
    kind: "system",
    cause,
    note: text.length > NEEDS_YOU_NOTE_MAX ? `${text.slice(0, NEEDS_YOU_NOTE_MAX - 1)}…` : text,
    at: at.toISOString(),
    ...(run ? { run: { id: run.id, step: run.step } } : {}),
  };
}

/**
 * Flags a ticket Needs-you for a system cause (ADR-0189): the note goes on the timeline and is
 * stored beside the flag, so the ticket page, the inbox and MCP say why without the timeline.
 */
export async function flagForAndy(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  cause: NeedsYouCause,
  note: string,
  at: Date = new Date(),
): Promise<void> {
  await tracker.addComment(ticket.projectId, ticket.id, note, "system");
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    { fields: { needsAttention: true, needsYouReason: systemReasonOf(cause, note, at) } },
    "system",
  );
}
