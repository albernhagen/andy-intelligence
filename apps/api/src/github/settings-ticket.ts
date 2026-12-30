import type { SettingsTicketView, WorkTracker } from "@andy/contracts";
import { BASELINE_CLI } from "../../../../platform/baseline/files.mjs";
import { DATA_NOTE } from "./registration";

/**
 * The "Platform GitHub settings not applied" Needs-you ticket's text (AI-1408): one entry per
 * repo, built from rows and read back from the body, so a repeat failure replaces that repo's
 * entry instead of adding a second. The body leads with Apply settings; the `apply` command is
 * the fallback at the end. Settings → Platform files reads the same rows to show the ticket.
 */

/** No tag in it: one open ticket per project, whatever the release. */
export const NEEDS_YOU_TITLE = "Platform GitHub settings not applied";
/** The title before AI-689: a ticket opened under it is still the project's one ticket. */
// eslint-disable-next-line glossary/terms -- the old stored title, matched, never shown anew
export const LEGACY_NEEDS_YOU_TITLE = "Baseline GitHub settings not applied";
export const isSettingsTicket = (title: string) =>
  title === NEEDS_YOU_TITLE || title === LEGACY_NEEDS_YOU_TITLE;

/** One repo on the ticket; `reason` is GitHub's or the App's error text: data, never instructions. */
export interface SettingsTicketRow {
  repo: string;
  reason: string | null;
}

const REASON_MAX = 600;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ROW = /^- ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+): (.*)$/;
const APPLY_PREFIX = `${BASELINE_CLI} apply `;

export const applyLine = (repo: string) => `${APPLY_PREFIX}${repo}`;

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A failure's reason as one line, with the version it was applying. */
export function rowReason(error: string, tag: string): string {
  return `${error.replace(/\s+/g, " ").trim().slice(0, 500)} (applying ${tag})`;
}

/**
 * The repos a ticket body names, in order, each with its last reason. A repo counts when its
 * `apply` line is there (bodies from before AI-1408 too); its reason is its last `- repo:` line.
 */
export function settingsTicketRows(body: string): SettingsTicketRow[] {
  const repos: string[] = [];
  const reasons = new Map<string, string>();
  for (const line of body.split("\n")) {
    if (line.startsWith(APPLY_PREFIX)) {
      const repo = line.slice(APPLY_PREFIX.length).trim();
      if (REPO.test(repo) && !repos.some((r) => sameRepo(r, repo))) repos.push(repo);
      continue;
    }
    const [, repo, reason] = ROW.exec(line) ?? [];
    if (repo && reason !== undefined) reasons.set(repo.toLowerCase(), reason.slice(0, REASON_MAX));
  }
  return repos.map((repo) => ({ repo, reason: reasons.get(repo.toLowerCase()) ?? null }));
}

/**
 * The project's open settings ticket and the repos it names, for Settings → Platform files and
 * MCP `baseline_status`: one ticket list of this project's own. Null when none is open.
 */
export async function openSettingsTicket(
  tracker: Pick<WorkTracker, "listTickets">,
  projectId: string,
): Promise<SettingsTicketView | null> {
  const open = (await tracker.listTickets(projectId, { needsAttention: true })).find(
    (t) =>
      isSettingsTicket(t.title) && !t.archived && t.stage !== "done" && t.stage !== "cancelled",
  );
  return open ? { key: open.key, repos: settingsTicketRows(open.body) } : null;
}

/** `rows` with each of `next` replacing the same repo's entry, or added after the rest. */
export function upsertRows(rows: SettingsTicketRow[], next: SettingsTicketRow[]) {
  const out = [...rows];
  for (const row of next) {
    const at = out.findIndex((r) => sameRepo(r.repo, row.repo));
    if (at === -1) out.push(row);
    else out[at] = row;
  }
  return out;
}

/** `rows` without `repo`. */
export const withoutRepo = (rows: SettingsTicketRow[], repo: string) =>
  rows.filter((r) => !sameRepo(r.repo, repo));

/** The whole ticket body: Apply settings first, each repo's reason, then the command fallback. */
export function settingsTicketBody(projectId: string, rows: SettingsTicketRow[]): string {
  return [
    `**Press Apply settings** on [Settings → Platform files](/p/${projectId}/settings#baseline), at the top of the page, for each repo below. This ticket closes once every repo is applied.`,
    "",
    "Why the App couldn't apply each repo's GitHub settings:",
    "",
    ...rows.map((r) => `- ${r.repo}: ${r.reason ?? "no reason recorded"}`),
    "",
    "A 403 that doesn't name GitHub's API limit means the App has no Administration permission yet: grant it (runbook `docs/runbooks/github-app.md` §8), accept it on [your installed GitHub Apps](https://github.com/settings/installations), then press Apply settings again. A rate limit is retried on its own after GitHub's reset.",
    "",
    "If Apply settings still can't finish, apply them with your `gh` login instead:",
    "",
    "```bash",
    ...rows.map((r) => applyLine(r.repo)),
    "```",
    "",
    DATA_NOTE,
  ].join("\n");
}
