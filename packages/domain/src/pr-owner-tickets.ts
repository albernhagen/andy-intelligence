import type { CodeHost, OpenPullRequest, Stage, Ticket } from "@andy/contracts";
import { repoLine } from "./main-fixes";
import { hasTitleKey, keyedTitle } from "./pr-title";
import { ticketKeyFor } from "./pull-requests";

/**
 * How the tickets that own a PR are named and found (AI-730, ADR-0253; AI-1310, ADR-0631): an
 * unowned PR's owner and fix tickets (`unowned-prs.ts`) and the ticket the App files for each PR
 * it opens (`app-pr-tickets.ts`). Each carries a `PR: <repo>#N` line.
 */

export const BOT_FIX_PREFIX = "Fix bot PR #";
export const UNOWNED_PREFIX = "Unowned PR #";
/** AI-1310: the ticket the App files for a PR it opens; it owns the PR as an unowned one's does. */
export const APP_PR_PREFIX = "App PR: ";
/** Who opened a ticketless `claude/` PR, as its owner ticket's title ends (`who` in unowned-prs.ts). */
export const SESSION_OPENER = "a Claude session";
/** AI-1310: App PR titles given their ticket key per sweep (each one read and one write). */
export const MAX_RETITLES = 5;

/** `#N` in `repo`: the line a filed ticket carries so a later run finds it. */
export const prLine = (repo: string, number: number) => `PR: ${repo.toLowerCase()}#${number}`;

const forPr = (t: Pick<Ticket, "title" | "body">, prefix: string, repo: string, n: number) =>
  t.title.startsWith(`${prefix}${n}`) &&
  t.title.charAt(`${prefix}${n}`.length) === ":" &&
  t.body.includes(prLine(repo, n));

/** An unowned PR's fix ticket for PR `n` of `repo` (the title keeps "bot" from AI-730). */
export const isBotFixTicketFor = (t: Pick<Ticket, "title" | "body">, repo: string, n: number) =>
  forPr(t, BOT_FIX_PREFIX, repo, n);

/** The PR number an App PR ticket's `PR:` line names for `repo` (AI-1310); null when none. */
export function appPrNumber(t: Pick<Ticket, "title" | "body">, repo: string): number | null {
  if (!t.title.startsWith(APP_PR_PREFIX)) return null;
  const want = prLine(repo, 0).slice(0, -1);
  const line = t.body.split("\n").find((l) => l.startsWith(want));
  const n = Number(line?.slice(want.length));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The ticket that owns PR `n` of `repo`: an unowned PR's, or the one the App filed (AI-1310). */
export const isOwnerTicketFor = (t: Pick<Ticket, "title" | "body">, repo: string, n: number) =>
  forPr(t, UNOWNED_PREFIX, repo, n) || appPrNumber(t, repo) === n;

export const CLOSED_STAGES = new Set(["done", "cancelled"]);

/** AI-1147: the stages an open owner ticket can be in, most likely first. */
export const OWNER_STAGES = [
  "ready_for_review",
  "in_progress",
  "ready",
  "backlog",
  "verifying",
] as const satisfies readonly Stage[];

/** The open ticket that owns PR `n` of `repo`, in any stage short of Done and Cancelled. */
export const isOpenOwnerFor = (t: Ticket, repo: string, n: number) =>
  !t.archived && !CLOSED_STAGES.has(t.stage) && isOwnerTicketFor(t, repo, n);

/** Any fix ticket filed for an unowned PR of `repo`. */
export const isAnyBotFixFor = (t: Pick<Ticket, "title" | "body">, repo: string) =>
  t.title.startsWith(BOT_FIX_PREFIX) && t.body.includes(repoLine(repo));

/** Any owner ticket: an unowned PR's or an App PR's. Never built, never a session's work. */
export const isOwnerTicket = (t: Pick<Ticket, "title">) =>
  t.title.startsWith(UNOWNED_PREFIX) || t.title.startsWith(APP_PR_PREFIX);

/** The PR number an owner ticket names for `repo`; null for any other ticket. */
export function ownedPrNumber(t: Pick<Ticket, "title" | "body">, repo: string): number | null {
  if (t.title.startsWith(APP_PR_PREFIX)) return appPrNumber(t, repo);
  if (!t.title.startsWith(UNOWNED_PREFIX)) return null;
  return Number(/^Unowned PR #(\d{1,9}):/.exec(t.title)?.[1]) || null;
}

/**
 * An owner ticket for a PR no update from main can act on: a bot's or the App's (their branches
 * are never sync branches). Session PR scans skip these so they don't spend their read cap.
 */
export const isNonSessionOwnerTicket = (t: Pick<Ticket, "title">) =>
  t.title.startsWith(APP_PR_PREFIX) ||
  (t.title.startsWith(UNOWNED_PREFIX) && !t.title.endsWith(`: opened by ${SESSION_OPENER}`));

/**
 * AI-1310: the App's open PRs whose title has no ticket key get one (the `release-note` check
 * fails them otherwise): the key their branch or first line names, else their owner ticket's
 * (`ownerOf` finds or files it; null when it gets none, or its cap is spent). At most `MAX_RETITLES` tries per
 * call; a failed one is logged. Returns the PRs retitled.
 */
export async function retitleAppPrs(
  host: Pick<CodeHost, "retitlePullRequest">,
  projectKey: string,
  repo: string,
  prs: readonly OpenPullRequest[],
  ownerOf: (pr: OpenPullRequest) => Promise<Pick<Ticket, "key"> | null>,
): Promise<number[]> {
  const done: number[] = [];
  let tries = 0;
  for (const pr of prs) {
    if (tries >= MAX_RETITLES || !host.retitlePullRequest) break;
    if (pr.authorKind !== "app" || pr.fromFork || hasTitleKey(pr.title)) continue;
    try {
      const key = ticketKeyFor(projectKey, pr) ?? (await ownerOf(pr))?.key;
      if (!key) continue;
      tries++;
      if (await host.retitlePullRequest(repo, pr.number, keyedTitle(key, pr.title))) {
        done.push(pr.number);
      }
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "App PR not retitled",
          component: "unowned-prs",
          repo,
          pr: pr.number,
          error,
        }),
      );
    }
  }
  return done;
}
