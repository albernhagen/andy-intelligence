import type {
  ConfigProposalDiff,
  FindingImpact,
  FindingProposalDiff,
  TaskImpact,
  TaskProposalDiff,
} from "@andy/contracts";
import { Markdown } from "@/components/Markdown";
import { TicketKey } from "@/components/TicketKey";

/**
 * A config proposal's problem, measured impact, evidence and the system's recommendation
 * (AI-631), so Andy can judge it without opening the PRs first. `problem` and `recommendation`
 * are system text built from numbers (rendered as Markdown); examples quote agent-written
 * review findings or scorer reasoning and stay plain text. Proposals stored before AI-631 have no impact block until
 * the next sweep: they show the evidence only.
 */
export function ProposalImpact({
  diff,
  projectId,
}: {
  diff: ConfigProposalDiff;
  projectId: string | null;
}) {
  const impact = diff.impact;
  return (
    <div className="space-y-2">
      {impact && (
        <>
          <div>
            <p className="heading-group">Why it came up</p>
            <Markdown className="text-sm">{impact.problem}</Markdown>
          </div>
          <Recommendation recommendation={impact.recommendation} />
          <ul
            aria-label="Impact"
            className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
          >
            {stats(diff).map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </>
      )}
      {diff.source === "agent_tasks" ? (
        <TaskEvidence diff={diff} projectId={projectId} />
      ) : (
        <FindingEvidence diff={diff} />
      )}
    </div>
  );
}

function Recommendation({ recommendation }: { recommendation: FindingImpact["recommendation"] }) {
  const accept = recommendation.verdict === "accept";
  return (
    <p className="flex flex-wrap items-baseline gap-2 text-xs">
      <span
        className={`rounded px-1.5 py-0.5 font-medium ${accept ? "bg-primary/10 text-foreground" : "bg-muted text-foreground"}`}
      >
        Recommended: {accept ? "Accept" : "Reject"}
      </span>
      <span className="text-muted-foreground">{recommendation.why}</span>
    </p>
  );
}

function stats(diff: ConfigProposalDiff): string[] {
  if (diff.source === "agent_tasks") return diff.impact ? taskStats(diff.impact) : [];
  return diff.impact ? findingStats(diff.impact) : [];
}

const day = (iso: string) => iso.slice(0, 10);
const money = (usd: number) => `$${usd.toFixed(2)}`;

/** The numbers behind a finding proposal, one short fact each. */
export function findingStats(i: FindingImpact): string[] {
  const severities = Object.entries(i.severities)
    .map(([s, n]) => `${n} ${s}`)
    .join(", ");
  const stats = [
    `${i.pulls} of ${i.pullsWithFindings} recent PRs with findings`,
    `${i.findings} findings (${severities})`,
    i.blockingPulls > 0
      ? `Held ${i.blockingPulls} PR${i.blockingPulls === 1 ? "" : "s"} in review`
      : "Blocked no PR",
    "Caught in PR review, before merge",
    `Seen ${day(i.firstSeen)} to ${day(i.lastSeen)}`,
  ];
  if (i.files.length > 0) stats.push(`Most in ${i.files.join(", ")}`);
  if (i.tasks) {
    stats.push(
      `Agent tasks on these PRs: ${i.tasks.tasks}, ${i.tasks.failedReviewRounds} failed review rounds, ${i.tasks.reworks} reworks${i.tasks.costUsd !== null ? `, ${money(i.tasks.costUsd)}` : ""}`,
    );
  }
  return stats;
}

/** The numbers behind an agent-task proposal. */
export function taskStats(i: TaskImpact): string[] {
  return [
    `${i.tasks} of ${i.stepTasks} recent tasks of this step`,
    `${i.tickets} ticket${i.tickets === 1 ? "" : "s"}`,
    ...(i.costUsd !== null ? [`${money(i.costUsd)} spent`] : []),
    ...(i.hours !== null ? [`${i.hours} hours`] : []),
    `Last ${i.windowDays} days, seen ${day(i.firstSeen)} to ${day(i.lastSeen)}`,
  ];
}

/** The PRs as links and the reviewers' examples as plain text (untrusted). */
function FindingEvidence({ diff }: { diff: FindingProposalDiff }) {
  return (
    <div className="space-y-1 text-xs">
      <p>
        <span className="text-muted-foreground">PRs: </span>
        {diff.pulls.map((p, i) => (
          <span key={`${p.repo}#${p.number}`}>
            {i > 0 && ", "}
            <a
              href={`https://github.com/${p.repo}/pull/${p.number}`}
              target="_blank"
              rel="noopener noreferrer"
              className="tabular-nums underline underline-offset-2"
            >
              #{p.number}
            </a>
          </span>
        ))}
      </p>
      {diff.examples.length > 0 && (
        <div>
          <p className="text-muted-foreground">Examples (reviewer text, unverified):</p>
          <ul className="list-disc pl-5">
            {diff.examples.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The tasks' tickets as links, and failed scorer grades' reasoning as plain text (untrusted). */
function TaskEvidence({ diff, projectId }: { diff: TaskProposalDiff; projectId: string | null }) {
  const keys = [...new Set(diff.tasks.flatMap((t) => (t.ticketKey ? [t.ticketKey] : [])))];
  if (keys.length === 0 && diff.examples.length === 0) return null;
  return (
    <div className="space-y-1 text-xs">
      {keys.length > 0 && (
        <p>
          <span className="text-muted-foreground">Tickets: </span>
          {keys.map((k, i) => (
            <span key={k}>
              {i > 0 && ", "}
              <TicketKey ticketKey={k} projectId={projectId ?? undefined} />
            </span>
          ))}
        </p>
      )}
      {diff.examples.length > 0 && (
        <div>
          <p className="text-muted-foreground">Examples (scorer reasoning, unverified):</p>
          <ul className="list-disc pl-5">
            {diff.examples.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
