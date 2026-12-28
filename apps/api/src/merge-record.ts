import type {
  EventActor,
  MergeMode,
  Project,
  PullRequest,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { baselineBranch, ownerTicketOf, ticketKeyFor, ticketMergeMode } from "@andy/domain";

/**
 * What a merge records and on which ticket (`PullRequestMerger`, ADR-0124 "Record"); out of
 * `merge.ts` for its size.
 */
type Reader = Pick<WorkTracker, "getTicketByKey" | "getLatestPullRequest" | "listTickets">;

/**
 * The ticket the PR names (head branch, then the description's first line), only when its
 * latest linked PR is this one: PR text can name any ticket, but the link is recorded from
 * GitHub's own PR events, so a PR can't borrow another PR's ticket in Ready for review.
 */
async function namedTicketOf(
  tracker: Reader,
  project: Project,
  pr: PullRequest,
): Promise<Ticket | null> {
  const key = ticketKeyFor(project.key, pr);
  const ticket = key ? await tracker.getTicketByKey(project.id, key) : null;
  if (!ticket) return null;
  const linked = await tracker.getLatestPullRequest(project.id, ticket.id);
  return linked?.number === pr.number && linked.url === pr.url ? ticket : null;
}

/** AI-1266: a ticket already Done or Cancelled, which a later PR naming it can't merge through. */
const isClosedTicket = (t: Pick<Ticket, "stage">) => t.stage === "done" || t.stage === "cancelled";

/**
 * The PR's named ticket (`namedTicketOf`), and the one it is judged through: that ticket unless
 * it is already Done or Cancelled (AI-1266), when the PR's follow-up (its owner ticket) is.
 */
export async function judgedTicketOf(tracker: Reader, project: Project, pr: PullRequest) {
  const named = await namedTicketOf(tracker, project, pr);
  return { named, ticket: named && !isClosedTicket(named) ? named : null };
}

/**
 * The ticket a queued PR is recorded on: the one it names, else (AI-992) its owner ticket when
 * it is an unowned PR's (`owned`) and not a baseline update PR's (those have no ticket). AI-1266:
 * a named ticket already Done or Cancelled gives way to the PR's follow-up (its owner ticket)
 * when it has one.
 */
export async function recordedTicketOf(
  tracker: Reader,
  project: Project,
  repo: string,
  pr: PullRequest,
): Promise<{ ticket: Ticket | null; owned: boolean }> {
  const named = await namedTicketOf(tracker, project, pr);
  if (named && !isClosedTicket(named)) return { ticket: named, owned: false };
  if (!named && baselineBranch(pr.headRef)?.kind === "update") {
    return { ticket: null, owned: false };
  }
  const owner = await ownerTicketOf(tracker, project, repo, pr);
  return owner ? { ticket: owner, owned: true } : { ticket: named, owned: false };
}

/** The merge mode a PR is judged under: its ticket's (overrides included), else the project's. */
export async function modeOf(
  tracker: WorkTracker,
  project: Project,
  ticket: Ticket | null,
): Promise<MergeMode | null> {
  return ticket ? ticketMergeMode(tracker, project, ticket) : project.mergeMode;
}

/** The comment a merge leaves on its ticket: who asked, under which mode, and the verdict. */
export function mergeRecord(
  pr: PullRequest,
  mode: MergeMode | null,
  actor: EventActor,
  ownerApproval: boolean,
): string {
  const checked =
    "verdict merge (every check and both reviews passed on that head, and it contains the latest default branch).";
  if (actor === "system" && !ownerApproval) {
    return `The merge queue merged PR #${pr.number} at ${pr.headSha.slice(0, 12)} on its own under merge mode ${mode} (ADR-0223), with no merge_pr call: ${checked}`;
  }
  if (ownerApproval) {
    return `Merged PR #${pr.number} at ${pr.headSha.slice(0, 12)} on Andy's Merge in the web app (ADR-0157), which waives what merge mode ${mode} keeps for him: ${checked}`;
  }
  return `merge_pr merged PR #${pr.number} at ${pr.headSha.slice(0, 12)}, asked by ${actor}, under merge mode ${mode}: ${checked}`;
}
