import type { OpenPullRequest, Ticket } from "@andy/contracts";
import { RETIRE_BRANCH_PREFIX } from "./config-proposals-pr";
import { ticketKeyFor } from "./pull-requests";

/**
 * Which open PRs the unowned PR sweep (`unowned-prs.ts`) owns, and as which kind; out of that
 * file for its size.
 */

export type UnownedKind = "bot" | "app" | "session";

const SESSION_BRANCH = /^claude\//;
/** The agent rules' fallback session branch, `<KEY>/<name>` (as `SYNC_BRANCH`). */
const KEY_BRANCH = /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9]/;
const CLOSED = new Set(["done", "cancelled"]);

/**
 * The PR's kind when no ticket owns it and it is one this rule acts on; null otherwise. AI-1266:
 * a session PR naming a ticket in `closedKeys` (Done or Cancelled: an earlier PR for it merged)
 * is a session PR no ticket owns: the merge check refuses it on its ticket's stage, and that
 * ticket is never reopened.
 */
export function unownedKind(
  projectKey: string,
  pr: OpenPullRequest,
  closedKeys?: ReadonlySet<string>,
): UnownedKind | null {
  if (pr.draft || pr.fromFork || pr.headRef.startsWith("agent/")) return null;
  // AI-947: a retire or revert PR on a measured rule waits for Andy's merge, never the queue.
  if (pr.headRef.startsWith(RETIRE_BRANCH_PREFIX)) return null;
  const named = ticketKeyFor(projectKey, pr);
  if (named) return closedKeys?.has(named) && isSessionPr(pr) ? "session" : null;
  if (pr.authorKind === "app") return "app";
  if (pr.authorKind === "bot") return "bot";
  return SESSION_BRANCH.test(pr.headRef) ? "session" : null;
}

/** A person's PR on a session's branch: `claude/<name>` or `<KEY>/<name>` (AI-1266). */
const isSessionPr = (pr: OpenPullRequest) =>
  pr.authorKind === "user" && (SESSION_BRANCH.test(pr.headRef) || KEY_BRANCH.test(pr.headRef));

/**
 * Keys of the project's Done and Cancelled tickets, for `unownedKind` (AI-1266); the tickets are
 * read only when a session PR in `prs` names a key, else undefined.
 */
export async function closedKeysFor(
  projectKey: string,
  prs: readonly OpenPullRequest[],
  tickets: () => Promise<readonly Pick<Ticket, "key" | "stage">[]>,
): Promise<Set<string> | undefined> {
  if (!prs.some((p) => isSessionPr(p) && ticketKeyFor(projectKey, p))) return undefined;
  return new Set((await tickets()).filter((t) => CLOSED.has(t.stage)).map((t) => t.key));
}

/**
 * The owner ticket's note for a session PR naming a closed ticket (AI-1266): it is the PR's
 * follow-up; the closed ticket stays as it is. `key` passed the ticket key pattern.
 */
export const followsNote = (number: number, key: string) =>
  `Follows: ${key}. PR #${number} names ${key}, which is already Done or Cancelled (an earlier PR for it merged), so its merge check refused it as not in In review. This ticket is its follow-up and the merge queue judges the PR through it; ${key} is never reopened or moved (AI-1266).`;
