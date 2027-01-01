import {
  WorkTrackerError,
  checkCommandsOf,
  compareRanks,
  type CodeHost,
  type NewTicket,
  type Ticket,
  type UnrunCheck,
  type WorkTracker,
} from "@andy/contracts";
import { filedOrder, oldest } from "../platform-fix-waiters";
import { rankBetween } from "../ranks";
import { ciAnswers, type CheckAnswer, type CiReader } from "./ci-coverage";
import { CLOSED, addBuild, buildLine, type LeftBy } from "./hand-offs";
import { log } from "./shared";

/**
 * AI-1557 (ADR-0785): the checks a build couldn't run. One the project's CI runs on the PR needs
 * nothing more. One no CI job runs is a gap in the project's CI, not in this build: the platform
 * keeps one standing ticket per project and check, in Up next, and adds each build to it. Closed,
 * it is settled and never filed again, so a check Andy doesn't want, or one CI runs in a way the
 * platform can't see, doesn't come back with every build.
 *
 * A check against an outside service files nothing (AI-1582): no CI job is asked to prove it.
 *
 * The ticket goes to Up next, so it holds no free agent text: only the check's name, one the
 * platform recognises as a check (`check-names.ts`) or one of two fixed names. Its words and
 * reason stay in the PR. Refine and builds follow, so filing is capped: `UNRUN_TICKETS_OPEN_MAX`
 * open per project, `UNRUN_TICKETS_WEEK_MAX` new a week, and none from the build of a standing
 * ticket.
 */

/** Standing tickets open at once in a project (ADR-0191: refine and builds follow from them). */
export const UNRUN_TICKETS_OPEN_MAX = 5;
/** Standing tickets filed in a project in 7 days, closed ones counted (ADR-0191). */
export const UNRUN_TICKETS_WEEK_MAX = 5;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** On a ticket until it reaches Up next, so a failed rank write is retried by the next build. */
const NOT_QUEUED = "**Not in Up next yet:** the next build that reports this check moves it there.";

const nameLine = (name: string) => `**CI never runs:** ${name}`;

function standingTicket(a: CheckAnswer, build: LeftBy): NewTicket {
  return {
    title: `CI never runs: ${a.name}`,
    type: "chore",
    body: [
      "Builds can't run this check in their sandbox, and no job that starts on a pull request runs it, so nothing proves it before a merge.",
      nameLine(a.name),
      "Make a job that starts on pull requests run it. If one already does in a way the platform can't see, or the check isn't worth running, cancel this ticket: the platform files it once per project and not again after it is closed.",
      "The name is from a build agent's result; the platform never runs it. Each pull request below says why its build couldn't.",
      NOT_QUEUED,
      "**Builds that couldn't run it:**",
      buildLine(build),
    ].join("\n\n"),
    acceptanceCriteria: [
      `WHEN a pull request is opened THE SYSTEM SHALL run this check in CI: ${a.name}`,
    ],
  };
}

type Tracker = Pick<
  WorkTracker,
  "getProject" | "listTickets" | "getTicket" | "createTicket" | "updateTicket"
>;

const isOpen = (t: Ticket) => !t.archived && !CLOSED.has(t.stage);

/** The project's tickets for the check `name`. */
const standingFor = (tickets: readonly Ticket[], name: string) =>
  tickets.filter((t) => t.body.split("\n").includes(nameLine(name)));

/**
 * Moves a standing ticket to the end of Up next, and drops the line saying it isn't there. Read
 * fresh again when another build wrote to the ticket in between.
 */
async function queue(tracker: Tracker, { projectId, id }: Ticket, at: Date): Promise<Ticket> {
  for (let tries = 1; ; tries++) {
    const all = await tracker.listTickets(projectId);
    const last = all
      .filter((t) => t.stage === "backlog")
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks)
      .at(-1);
    const now = await tracker.getTicket(projectId, id);
    if (!now) throw new Error(`standing ticket ${id} not found`);
    const fields = {
      body: now.body.replace(`\n\n${NOT_QUEUED}`, ""),
      upNextRank: rankBetween(last ?? null, null),
      upNextAt: at.toISOString(),
    };
    try {
      return await tracker.updateTicket(
        projectId,
        id,
        { fields, ifUpdatedAt: now.updatedAt },
        "system",
      );
    } catch (err) {
      const moved = err instanceof WorkTrackerError && err.code === "conflict";
      if (!moved || tries === 3) throw err;
    }
  }
}

/**
 * Files the standing ticket at the end of Up next. When another build filed the same one at the
 * same moment, the older stays: this one is withdrawn before anything can start on it.
 */
async function fileStanding(
  tracker: Tracker,
  a: CheckAnswer,
  build: LeftBy,
  at: Date,
): Promise<Ticket> {
  const { projectId } = build.source;
  const made = await tracker.createTicket(projectId, standingTicket(a, build), "system");
  const now = await tracker.listTickets(projectId);
  const first = oldest(standingFor(now, a.name).filter(isOpen));
  if (first && filedOrder(first) < filedOrder(made)) {
    const reason = `Filed at the same moment as ${first.key}, for the same check`;
    await tracker.updateTicket(
      projectId,
      made.id,
      { fields: { archived: true }, stage: { to: "cancelled", forced: false, reason } },
      "system",
    );
    await addBuild(tracker, first, build);
    return first;
  }
  return queue(tracker, made, at);
}

/** Why no new standing ticket may be filed from this build now; null when one may. */
function capReached(all: readonly Ticket[], build: LeftBy, at: Date): string | null {
  const standing = all.filter((t) => !t.archived && t.body.includes(`\n${nameLine("")}`));
  if (standing.some((t) => t.key === build.source.key)) {
    return "this build's ticket is itself for a check CI never runs";
  }
  if (standing.filter(isOpen).length >= UNRUN_TICKETS_OPEN_MAX) {
    return `this project has ${UNRUN_TICKETS_OPEN_MAX} such tickets open`;
  }
  const since = at.getTime() - WEEK_MS;
  if (standing.filter((t) => Date.parse(t.createdAt) > since).length >= UNRUN_TICKETS_WEEK_MAX) {
    return `this project filed ${UNRUN_TICKETS_WEEK_MAX} such tickets in the last 7 days`;
  }
  return null;
}

/**
 * Settles one check no CI job runs; returns its line for the report comment. `all` is the
 * project's tickets, read once per report; a ticket filed here is added to it.
 */
async function settle(
  tracker: Tracker,
  all: Ticket[],
  a: CheckAnswer,
  build: LeftBy,
  at: Date,
): Promise<string> {
  const mine = standingFor(all, a.name);
  const open = oldest(mine.filter(isOpen));
  if (open) {
    const waiting = open.stage === "backlog" && !open.upNextRank && open.body.includes(NOT_QUEUED);
    if (waiting) await queue(tracker, open, at);
    await addBuild(tracker, open, build);
    return `- ${a.name}: no CI job runs it. Added to ${open.key}.`;
  }
  const closed = oldest(mine);
  if (closed)
    return `- ${a.name}: no CI job seems to run it. ${closed.key} is closed, so nothing was filed.`;
  const capped = capReached(all, build, at);
  if (capped) return `- ${a.name}: no CI job runs it. Not filed: ${capped}.`;
  const made = await fileStanding(tracker, a, build, at);
  all.push(made);
  return `- ${a.name}: no CI job runs it. ${made.key} in Up next asks for one.`;
}

/** Where the project's CI is read: the PR's branch. */
export interface CiSource {
  host: Pick<CodeHost, "getRepo" | "listFiles" | "readFile"> | null;
  reader: CiReader | null;
  repo: string | undefined;
  branch: string | null;
}

/**
 * Settles the checks a succeeded build couldn't run and returns the lines for its report comment;
 * empty when CI runs them all. Called once per run, after the run is recorded. Never throws.
 */
export async function settleUnrunChecks(
  tracker: Tracker,
  build: LeftBy,
  checks: readonly UnrunCheck[],
  { host, reader, repo, branch }: CiSource,
  at: Date,
): Promise<string> {
  if (checks.length === 0 || !host || !reader || !repo || !branch) return "";
  // The project's check commands may name a ticket (AI-1576); unread, only the default ones do.
  const project = await tracker.getProject(build.source.projectId).catch(() => null);
  const own = checkCommandsOf(project ?? {});
  const answers = await ciAnswers(host, reader, { repo, ref: branch }, checks, own);
  const lines: string[] = [];
  let tickets: Ticket[] | null = null;
  for (const a of answers.filter((x) => x.answer !== "runs")) {
    if (a.answer === "outside") {
      lines.push(`- ${a.name}: it needs an outside service, so no CI ticket is filed.`);
      continue;
    }
    if (a.answer === "unknown") {
      lines.push(
        `- ${a.name}: the platform couldn't tell whether CI runs it, or doesn't know it as a check, so nothing was filed.`,
      );
      continue;
    }
    try {
      tickets ??= await tracker.listTickets(build.source.projectId);
      lines.push(await settle(tracker, tickets, a, build, at));
    } catch (err) {
      log("ERROR", "unrun check not filed", { runId: build.runId, error: String(err) });
      lines.push(`- ${a.name}: no CI job runs it, and its ticket couldn't be filed.`);
    }
  }
  return lines.length > 0 ? ["", "", "Not run in the build:", ...lines].join("\n") : "";
}
