import {
  LIVE_CHECK_LIMITS,
  type CodeHost,
  type EventActor,
  type LiveCheckRead,
  type Project,
  type Run,
  type RunStore,
  type WorkTracker,
} from "@andy/contracts";
import {
  gitHubWait,
  hasTaskLog,
  isPullRequestOf,
  namesProject,
  runHref,
  runLogTail,
  ticketHref,
  type LiveCheckFound,
  type LiveCheckReader,
} from "@andy/domain";

/**
 * Reads a live check's evidence (AI-1468, ADR-0733) with the access the control plane already has.
 * At most `LIVE_CHECK_LIMITS.reads` reads, each a fixed number of calls, and `LOGS_MAX` logs. Only
 * projects the ticket names and its owner can read. The task's workflow log shows its prompt, so
 * when the task runs in a repo that isn't known to be private, evidence from a repo that isn't
 * known to be public is left out and named as missing. A read GitHub refuses for good is a gap;
 * one it can't answer for now (its limit, an outage) throws, so the start waits.
 */

type Host = Pick<
  CodeHost,
  | "getRepo"
  | "getPullRequest"
  | "listPullRequestCommits"
  | "listHeadChecks"
  | "getWorkflowRun"
  | "workflowRunLog"
>;

export interface LiveCheckReaderDeps {
  tracker: Pick<
    WorkTracker,
    "listProjects" | "getTicketByKey" | "getLatestPullRequest" | "listEvents"
  >;
  runs: Pick<RunStore, "get" | "listForTicket">;
  host: Host;
  /** `ProjectAccess.canRead`: one rule for people, chat and live checks. */
  canRead: (actor: EventActor, projectId: string) => Promise<boolean>;
}

type Item = LiveCheckFound["items"][number];

/** The ticket's owner: the owner's own actor, as `ProjectAccess` reads it. */
const OWNER: EventActor = "andy";
/** What one ticket read brings besides the ticket and its PR. */
const TASKS_PER_TICKET = 3;
const COMMENTS_PER_TICKET = 10;
const COMMENT_CHARS = 600;
const SUMMARY_CHARS = 2_000;
/** The newest commits and the checks one PR read lists. */
const PR_LIST_MAX = 40;

/** Logs one check reads (two calls and a file each): as many as its prompt has room for. */
const LOGS_MAX = Math.floor(LIVE_CHECK_LIMITS.evidenceChars / LIVE_CHECK_LIMITS.itemChars);
/** In the source of every log item; the sort below reads it. */
const LOG_OF = ": end of its ";

/**
 * An item as JSON within its cap. `lists` run from the entry to drop first to the one to keep:
 * the longest list loses entries until it fits. `cut` comes first and names every list with
 * entries missing (`missing`: those cut before), so a gap in a list never reads as "it never
 * happened".
 */
function fitted(
  about: Record<string, unknown>,
  lists: Record<string, readonly unknown[]> = {},
  missing: readonly string[] = [],
): string {
  const max = LIVE_CHECK_LIMITS.itemChars;
  const kept = Object.entries(lists).map(([name, entries]) => ({ name, entries: [...entries] }));
  const cut = new Set(missing);
  const size = (list: { entries: unknown[] }) => JSON.stringify(list.entries).length;
  const text = () =>
    JSON.stringify(
      { cut: [...cut], ...about, ...Object.fromEntries(kept.map((l) => [l.name, l.entries])) },
      null,
      1,
    );
  while (text().length > max) {
    const longest = kept.filter((l) => l.entries.length > 0).sort((a, b) => size(b) - size(a))[0];
    if (!longest) break;
    longest.entries.shift();
    cut.add(longest.name);
  }
  if (text().length <= max) return text();
  cut.add("the end of this item");
  return text().slice(0, max);
}
/** A long text with its cut said, so its end doesn't read as all there was. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}… (cut)` : text;
/** Read from a log's end before its step inputs are dropped: they can be most of it. */
const LOG_READ_CHARS = 200_000;
/** The time GitHub starts each log line with. */
const LOG_TIME = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /;

/**
 * A log without what GitHub prints before each step runs: its script, `with:` and `env:`, from
 * `##[group]Run …` to `##[endgroup]`. The executor hands an agent's whole report from step to step
 * in `env:`, so there an agent's claim would read as something that happened. A log whose start
 * was cut inside a group loses that part too, since the group's name is gone.
 */
function withoutStepInputs(log: string): string {
  const kept: string[] = [];
  let inputs = false;
  let anyGroup = false;
  for (const line of log.replace(/\r\n?/g, "\n").split("\n")) {
    const text = line.replace(LOG_TIME, "").trimEnd();
    if (text === "##[endgroup]") {
      if (!anyGroup) kept.length = 0;
      else if (!inputs) kept.push(line);
      inputs = false;
      anyGroup = true;
    } else if (!inputs) {
      kept.push(line);
      if (text.startsWith("##[group]")) {
        inputs = text.startsWith("##[group]Run ");
        anyGroup = true;
      }
    }
  }
  return kept.join("\n");
}
/** A log's end is what settles a check, so a long one loses its start. */
const logEnd = (text: string) =>
  runLogTail(withoutStepInputs(text)).slice(-LIVE_CHECK_LIMITS.itemChars);

/** Records first, then logs, then agents' own words, so the prompt's cap drops the weakest first. */
const weight = (item: Item) => (item.claim ? 2 : item.source.includes(LOG_OF) ? 1 : 0);

/** Throws when GitHub can't answer for now; any other error is an answer, named as a gap. */
function throwIfPassing(err: unknown): void {
  if (gitHubWait(err, new Date())) throw err;
}

/** One check's reads: what they share. */
interface Reading extends LiveCheckReaderDeps {
  /** Whether evidence from this repo may be in the task's workflow log. */
  mayShow: (repo: string) => Promise<boolean>;
  gaps: LiveCheckFound["gaps"];
  logsLeft: number;
}

export function liveCheckReader(deps: LiveCheckReaderDeps): LiveCheckReader {
  return {
    async read(ticket, own, runRepo) {
      const found: LiveCheckFound = { items: [], gaps: [] };
      const visibility = repoVisibility(deps.host);
      const publicLog = (await visibility(runRepo)) !== "private";
      const projects = new Map((await deps.tracker.listProjects()).map((p) => [p.key, p]));
      const reading: Reading = {
        ...deps,
        mayShow: async (repo) => !publicLog || (await visibility(repo)) === "public",
        gaps: found.gaps,
        logsLeft: LOGS_MAX,
      };
      const seen = new Set<string>();
      const add = (items: Item[]) => {
        for (const item of items) {
          if (!seen.has(item.source)) found.items.push(item);
          seen.add(item.source);
        }
      };
      for (const read of (ticket.liveCheck?.reads ?? []).slice(0, LIVE_CHECK_LIMITS.reads)) {
        const label = readLabel(read);
        const project = projects.get(read.project);
        // One answer for unknown, unnamed and unreadable, so a gap never says a project exists.
        if (!project || !namesProject(ticket, project) || !(await mayRead(deps, project))) {
          found.gaps.push({
            text: `${label}: the ticket names no such project its owner can read`,
          });
          continue;
        }
        // Another project's tasks and tickets are as private as its repos.
        const repos = project.id === own.id ? [runRepo] : project.repos;
        if (publicLog && !(await allPublic(visibility, repos))) {
          if (project.id === own.id) {
            found.gaps.push({
              text: `${label}: GitHub doesn't say whether ${runRepo} is public, so nothing of it was read; check that the GitHub App can read it`,
              promptText: "One read was left out: its repo's visibility isn't known",
            });
            continue;
          }
          found.gaps.push({
            text: `${label}: ${project.key}'s repo isn't known to be public, and this check runs in ${runRepo}, whose workflow logs others can read; file the check in project ${project.key} instead`,
            promptText: "One read was left out: its repo isn't known to be public",
          });
          continue;
        }
        try {
          const items = await readOne(reading, read, project);
          if (items.length === 0) found.gaps.push({ text: `${label}: not found` });
          add(items);
        } catch (err) {
          throwIfPassing(err);
          console.log(
            JSON.stringify({
              severity: "WARNING",
              component: "live-check",
              message: "live check evidence not read",
              ticket: ticket.key,
              kind: read.kind,
              error: String(err),
            }),
          );
          found.gaps.push({ text: `${label}: reading it failed` });
        }
      }
      return { ...found, items: found.items.sort((a, b) => weight(a) - weight(b)) };
    },
  };
}

/** A read in a few words, for the ticket: "MEDI PR #12". */
function readLabel(read: LiveCheckRead): string {
  switch (read.kind) {
    case "ticket":
      return `ticket ${read.id}`;
    case "pull_request":
      return `${read.project} PR #${read.id}`;
    case "workflow_run":
      return `${read.project} workflow run ${read.id}`;
    case "agent_task":
      return `${read.project} agent task ${read.id}`;
  }
}

const mayRead = (deps: LiveCheckReaderDeps, project: Project) => deps.canRead(OWNER, project.id);

type Visibility = "public" | "private" | "unknown";

/** Each repo's visibility, read once; one GitHub won't show is `unknown`, never assumed. */
function repoVisibility(host: Host): (repo: string) => Promise<Visibility> {
  const known = new Map<string, Promise<Visibility>>();
  const look = async (repo: string): Promise<Visibility> => {
    const info = await host.getRepo(repo).catch((err: unknown) => {
      throwIfPassing(err);
      return null;
    });
    return info ? (info.private ? "private" : "public") : "unknown";
  };
  return (repo) => {
    const at = known.get(repo) ?? look(repo);
    known.set(repo, at);
    return at;
  };
}

async function allPublic(
  visibility: (repo: string) => Promise<Visibility>,
  repos: readonly string[],
): Promise<boolean> {
  if (repos.length === 0) return false;
  return (await Promise.all(repos.map(visibility))).every((v) => v === "public");
}

async function readOne(reading: Reading, read: LiveCheckRead, project: Project): Promise<Item[]> {
  const repo = project.repos[0];
  const isNumber = /^\d{1,20}$/.test(read.id);
  switch (read.kind) {
    case "ticket":
      return read.id.startsWith(`${project.key}-`) ? readTicket(reading, read.id, project) : [];
    case "pull_request":
      return repo && isNumber
        ? readPullRequest(reading.host, project.key, repo, Number(read.id))
        : [];
    case "workflow_run":
      return repo && isNumber ? readWorkflowRun(reading, project.key, repo, read.id) : [];
    case "agent_task": {
      const run = await reading.runs.get(read.id);
      return run?.projectId === project.id ? readTask(reading, project, run) : [];
    }
  }
}

/**
 * A ticket: its stage, its PR and its latest agent tasks with their logs, so a check can name a
 * ticket and never a run id refine couldn't know. Only the platform's and agents' comments: what
 * people wrote isn't evidence, and the prompt may land in a public log. Agents' comments are an
 * item of their own, a claim.
 */
async function readTicket(reading: Reading, key: string, project: Project): Promise<Item[]> {
  const { tracker, runs: runStore, host } = reading;
  const ticket = await tracker.getTicketByKey(project.id, key);
  if (!ticket) return [];
  const [pr, runs, events] = await Promise.all([
    tracker.getLatestPullRequest(project.id, ticket.id),
    runStore.listForTicket(project.id, ticket.id),
    tracker.listEvents(project.id, ticket.id),
  ]);
  const source = `Ticket ${ticket.key}`;
  const link = ticketHref(project.id, ticket.key);
  const latest = runs.slice(0, TASKS_PER_TICKET);
  const said = (by: (actor: EventActor) => boolean) =>
    events
      .filter((e) => e.kind === "comment" && by(e.actor))
      .map((e) => ({ at: e.createdAt, by: e.actor, text: clip(e.body ?? "", COMMENT_CHARS) }));
  const comments = said((actor) => actor === "system");
  // A task read below brings its own words with it.
  const agentComments = said(
    (actor) => actor.startsWith("agent:") && !latest.some((r) => actor === `agent:${r.id}`),
  );
  const moves = events
    .filter((e) => e.kind === "stage_changed")
    .map((e) => ({ at: e.createdAt, from: e.data.from, to: e.data.to }));
  const over = (list: readonly unknown[]) => list.length > COMMENTS_PER_TICKET;
  const items: Item[] = [
    {
      source,
      link,
      text: fitted(
        {
          key: ticket.key,
          title: ticket.title,
          stage: ticket.stage,
          blockedBy: ticket.blockedBy,
          needsYou: ticket.needsAttention,
          pullRequest: pr,
        },
        {
          moves: moves.slice(-COMMENTS_PER_TICKET),
          comments: comments.slice(-COMMENTS_PER_TICKET),
        },
        [
          ...(over(moves) ? ["moves"] : []),
          ...(over(comments) ? ["comments"] : []),
          ...(runs.length > latest.length ? ["agent tasks"] : []),
        ],
      ),
    },
  ];
  if (agentComments.length > 0) {
    items.push({
      source: `${source}: what agents said`,
      link,
      claim: true,
      text: fitted(
        {},
        { comments: agentComments.slice(-COMMENTS_PER_TICKET) },
        over(agentComments) ? ["comments"] : [],
      ),
    });
  }
  const repo = project.repos[0];
  // Its PR may be in another of the project's repos, where the same number is another PR.
  if (pr && repo && isPullRequestOf(repo, pr.url)) {
    try {
      items.push(...(await readPullRequest(host, project.key, repo, pr.number)));
    } catch (err) {
      throwIfPassing(err);
      reading.gaps.push({ text: `${project.key} PR #${pr.number}: reading it failed` });
    }
  }
  for (const run of latest) items.push(...(await readTask(reading, project, run)));
  return items;
}

const PASSED = new Set<string | null>(["success", "neutral", "skipped"]);

async function readPullRequest(
  host: Host,
  projectKey: string,
  repo: string,
  number: number,
): Promise<Item[]> {
  const pr = await host.getPullRequest(repo, number);
  if (!pr) return [];
  const [commits, listed] = await Promise.all([
    host.listPullRequestCommits(repo, number),
    host.listHeadChecks(repo, pr.headSha),
  ]);
  // Passed checks first: they are dropped before one that failed or still runs.
  const checks = listed.items
    .map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion }))
    .sort((a, b) => Number(PASSED.has(b.conclusion)) - Number(PASSED.has(a.conclusion)));
  return [
    {
      source: `${projectKey} PR #${number}`,
      link: pr.url,
      text: fitted(
        {
          number,
          title: pr.title,
          state: pr.state,
          draft: pr.draft,
          branch: pr.headRef,
          headSha: pr.headSha,
          mergeSha: pr.mergeSha ?? null,
          labels: pr.labels ?? [],
        },
        // The newest commits: a fix's commit is at the end.
        { commits: commits.items.slice(-PR_LIST_MAX), checks: checks.slice(-PR_LIST_MAX) },
        [
          ...(!commits.complete || commits.items.length > PR_LIST_MAX ? ["commits"] : []),
          ...(!listed.complete || checks.length > PR_LIST_MAX ? ["checks"] : []),
        ],
      ),
    },
  ];
}

/**
 * The end of one workflow run's log as an item: `job`'s, or without one the first failed job's,
 * else the last job's. Its source names the job, so a line missing from it proves nothing about
 * another job. None: the gap says so; one GitHub can't answer for now throws.
 */
async function readLog(
  reading: Reading,
  of: Pick<Item, "source" | "link">,
  repo: string,
  runId: string,
  job?: string,
): Promise<Item[]> {
  const which = job ? `\`${job}\` job's log` : "first failed job's log, else its last job's";
  if (reading.logsLeft <= 0) {
    reading.gaps.push({ text: `${of.source}: its log wasn't read, at most ${LOGS_MAX} are` });
    return [];
  }
  reading.logsLeft -= 1;
  const log = await reading.host
    .workflowRunLog(repo, runId, LOG_READ_CHARS, job)
    .catch((err: unknown) => {
      throwIfPassing(err);
      return null;
    });
  const text = logEnd(log ?? "");
  if (text.trim() === "") {
    reading.gaps.push({ text: `${of.source}: no log to read (${which})` });
    return [];
  }
  return [{ source: `${of.source}${LOG_OF}${which}`, link: of.link, text }];
}

async function readWorkflowRun(
  reading: Reading,
  projectKey: string,
  repo: string,
  id: string,
): Promise<Item[]> {
  const run = await reading.host.getWorkflowRun(repo, id);
  if (!run) return [];
  const about = { source: `${projectKey} workflow run ${id}`, link: run.url };
  return [
    {
      ...about,
      text: fitted({
        name: run.name,
        trigger: run.trigger,
        status: run.status,
        conclusion: run.conclusion,
        branch: run.headBranch,
        headSha: run.headSha,
        createdAt: run.createdAt ?? null,
      }),
    },
    ...(await readLog(reading, about, repo, id)),
  ];
}

/**
 * An agent task: its record, its agent's own words (a claim) and the end of its agent's log, which
 * is read only when its repo may be shown. A failed task may have failed in another job (its push,
 * say), so that job's log comes too.
 */
async function readTask(reading: Reading, project: Project, run: Run): Promise<Item[]> {
  const items = taskItems(project, run);
  const executor = hasTaskLog(run) ? run.executor : null;
  const known = project.repos.some((r) => r.toLowerCase() === executor?.repo.toLowerCase());
  const [record] = items;
  if (!executor || !known || !record) return items;
  if (!(await reading.mayShow(executor.repo))) {
    reading.gaps.push({
      text: `${record.source}: its log was left out, since its repo isn't known to be public`,
    });
    return items;
  }
  const agentJob = run.step === "preview-check" ? "preview" : "agent";
  const log = await readLog(reading, record, executor.repo, executor.externalId, agentJob);
  const failed =
    run.status === "failed"
      ? await readLog(reading, record, executor.repo, executor.externalId)
      : [];
  return [...items, ...log, ...failed.filter((f) => f.text !== log[0]?.text)];
}

/**
 * What a task's agent said, null when nothing. `classifyFailure` can copy the agent's report into
 * the failure, so its text is the agent's words too.
 */
function agentWords(run: Run): Record<string, unknown> | null {
  const { failure, neededPackages } = run;
  const reason = run.fixRun?.reason ?? run.syncRun?.reason ?? null;
  const lists = neededPackages.length + run.verification.length;
  if (!run.summary && !reason && !failure && lists === 0) return null;
  return {
    summary: clip(run.summary ?? "", SUMMARY_CHARS),
    reason,
    failure: failure && { evidence: failure.evidence, blocker: failure.blocker ?? null },
    neededPackages,
  };
}

/** What a task recorded, without its prompt; what its agent reported is an item of its own. */
function taskItems(project: Project, run: Run): Item[] {
  const source = `${project.key} agent task ${run.id}`;
  const link = runHref(project.id, run.id);
  const record: Item = {
    source,
    link,
    text: fitted({
      id: run.id,
      step: run.step,
      status: run.status,
      attempt: run.attempt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      error: run.error,
      failure: run.failure && { cause: run.failure.cause, platform: run.failure.platform },
      branch: run.branch,
      pullRequest: run.links.pullRequest ?? null,
      packagesRequest: run.packagesRequest ?? null,
      fix: run.fixRun ? { ...run.fixRun, reason: undefined } : null,
      sync: run.syncRun ? { ...run.syncRun, reason: undefined } : null,
      gateReasons: run.gateReasons,
    }),
  };
  const words = agentWords(run);
  if (!words) return [record];
  return [
    record,
    {
      source: `${source}: what its agent said`,
      link,
      claim: true,
      text: fitted(words, { verification: run.verification }),
    },
  ];
}
