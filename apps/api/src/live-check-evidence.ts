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
 * At most `LIVE_CHECK_LIMITS.reads` reads, each a fixed number of calls. Only projects the ticket
 * names and its owner can read. The task's workflow log shows its prompt, so when the task runs in
 * a repo that isn't known to be private, evidence from a repo that isn't known to be public is
 * left out and named as missing. It never throws for one failed read: the gap says so.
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
/** The newest commits and the checks one PR read lists. */
const PR_LIST_MAX = 40;

const json = (value: unknown) =>
  JSON.stringify(value, null, 1).slice(0, LIVE_CHECK_LIMITS.itemChars);
/** A log's end is what settles a check, so a long one loses its start. */
const logEnd = (text: string) => runLogTail(text).slice(-LIVE_CHECK_LIMITS.itemChars);

export function liveCheckReader(deps: LiveCheckReaderDeps): LiveCheckReader {
  return {
    async read(ticket, own, runRepo) {
      const found: LiveCheckFound = { items: [], gaps: [] };
      const visibility = repoVisibility(deps.host);
      const publicLog = (await visibility(runRepo)) !== "private";
      const projects = new Map((await deps.tracker.listProjects()).map((p) => [p.key, p]));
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
          found.gaps.push({
            text: `${label}: ${project.key}'s repo isn't known to be public, and this check runs in ${runRepo}, whose workflow logs others can read; file the check in project ${project.key} instead`,
            promptText: "One read was left out: its repo isn't known to be public",
          });
          continue;
        }
        try {
          const items = await readOne(deps, read, project, async (repo) =>
            publicLog ? (await visibility(repo)) === "public" : true,
          );
          if (items.length === 0) found.gaps.push({ text: `${label}: not found` });
          add(items);
        } catch (err) {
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
      return found;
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

/** Each repo's visibility, read once; one that can't be read is `unknown`, never assumed. */
function repoVisibility(host: Host): (repo: string) => Promise<Visibility> {
  const known = new Map<string, Promise<Visibility>>();
  const look = async (repo: string): Promise<Visibility> => {
    const info = await host.getRepo(repo).catch(() => null);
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

type MayShow = (repo: string) => Promise<boolean>;

async function readOne(
  deps: LiveCheckReaderDeps,
  read: LiveCheckRead,
  project: Project,
  mayShow: MayShow,
): Promise<Item[]> {
  const repo = project.repos[0];
  const isNumber = /^\d{1,20}$/.test(read.id);
  switch (read.kind) {
    case "ticket":
      return read.id.startsWith(`${project.key}-`) ? readTicket(deps, read.id, project) : [];
    case "pull_request":
      return repo && isNumber ? readPullRequest(deps.host, project.key, repo, Number(read.id)) : [];
    case "workflow_run":
      return repo && isNumber ? readWorkflowRun(deps.host, project.key, repo, read.id) : [];
    case "agent_task": {
      const run = await deps.runs.get(read.id);
      return run?.projectId === project.id ? readTask(deps.host, project, run, mayShow) : [];
    }
  }
}

/**
 * A ticket: its stage, its PR and its latest agent tasks, so a check can name a ticket and never a
 * run id refine couldn't know. Only the platform's and agents' comments: what people wrote isn't
 * evidence, and the prompt may land in a public log.
 */
async function readTicket(
  deps: LiveCheckReaderDeps,
  key: string,
  project: Project,
): Promise<Item[]> {
  const ticket = await deps.tracker.getTicketByKey(project.id, key);
  if (!ticket) return [];
  const [pr, runs, events] = await Promise.all([
    deps.tracker.getLatestPullRequest(project.id, ticket.id),
    deps.runs.listForTicket(project.id, ticket.id),
    deps.tracker.listEvents(project.id, ticket.id),
  ]);
  const comments = events
    .filter((e) => e.kind === "comment" && (e.actor === "system" || e.actor.startsWith("agent:")))
    .slice(-COMMENTS_PER_TICKET)
    .map((e) => ({ at: e.createdAt, by: e.actor, text: (e.body ?? "").slice(0, COMMENT_CHARS) }));
  const moves = events
    .filter((e) => e.kind === "stage_changed")
    .slice(-COMMENTS_PER_TICKET)
    .map((e) => ({ at: e.createdAt, from: e.data.from, to: e.data.to }));
  const about: Item = {
    source: `Ticket ${ticket.key}`,
    link: ticketHref(project.id, ticket.key),
    text: json({
      key: ticket.key,
      title: ticket.title,
      stage: ticket.stage,
      blockedBy: ticket.blockedBy,
      needsYou: ticket.needsAttention,
      pullRequest: pr,
      moves,
      comments,
    }),
  };
  const repo = project.repos[0];
  // Its PR may be in another of the project's repos, where the same number is another PR.
  const prItems =
    pr && repo && isPullRequestOf(repo, pr.url)
      ? await readPullRequest(deps.host, project.key, repo, pr.number).catch(() => [])
      : [];
  return [about, ...prItems, ...runs.slice(0, TASKS_PER_TICKET).map((r) => taskItem(project, r))];
}

async function readPullRequest(
  host: Host,
  projectKey: string,
  repo: string,
  number: number,
): Promise<Item[]> {
  const pr = await host.getPullRequest(repo, number);
  if (!pr) return [];
  const [commits, checks] = await Promise.all([
    host.listPullRequestCommits(repo, number),
    host.listHeadChecks(repo, pr.headSha),
  ]);
  return [
    {
      source: `${projectKey} PR #${number}`,
      link: pr.url,
      text: json({
        number,
        title: pr.title,
        state: pr.state,
        draft: pr.draft,
        branch: pr.headRef,
        headSha: pr.headSha,
        mergeSha: pr.mergeSha ?? null,
        labels: pr.labels ?? [],
        // The newest commits: a fix's commit is at the end.
        commits: commits.items.slice(-PR_LIST_MAX),
        commitsCut: !commits.complete || commits.items.length > PR_LIST_MAX,
        checks: checks.items
          .slice(0, PR_LIST_MAX)
          .map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
        checksCut: !checks.complete || checks.items.length > PR_LIST_MAX,
      }),
    },
  ];
}

async function readWorkflowRun(
  host: Host,
  projectKey: string,
  repo: string,
  id: string,
): Promise<Item[]> {
  const run = await host.getWorkflowRun(repo, id);
  if (!run) return [];
  const source = `${projectKey} workflow run ${id}`;
  const log = await host.workflowRunLog(repo, id, LIVE_CHECK_LIMITS.itemChars);
  return [
    {
      source,
      link: run.url,
      text: json({
        name: run.name,
        trigger: run.trigger,
        status: run.status,
        conclusion: run.conclusion,
        branch: run.headBranch,
        headSha: run.headSha,
        createdAt: run.createdAt ?? null,
      }),
    },
    ...(log ? [{ source: `${source}: end of its log`, link: run.url, text: logEnd(log) }] : []),
  ];
}

/** An agent task's record and the end of its log, which is read only when its repo may be shown. */
async function readTask(host: Host, project: Project, run: Run, mayShow: MayShow): Promise<Item[]> {
  const item = taskItem(project, run);
  const executor = hasTaskLog(run) ? run.executor : null;
  const known = project.repos.some((r) => r.toLowerCase() === executor?.repo.toLowerCase());
  if (!executor || !known || !(await mayShow(executor.repo))) return [item];
  const log = await host.workflowRunLog(
    executor.repo,
    executor.externalId,
    LIVE_CHECK_LIMITS.itemChars,
  );
  return log
    ? [item, { source: `${item.source}: end of its log`, link: item.link, text: logEnd(log) }]
    : [item];
}

/** What a task recorded, without its prompt. */
function taskItem(project: Project, run: Run): Item {
  return {
    source: `${project.key} agent task ${run.id}`,
    link: runHref(project.id, run.id),
    text: json({
      id: run.id,
      step: run.step,
      status: run.status,
      attempt: run.attempt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      error: run.error,
      failure: run.failure,
      branch: run.branch,
      pullRequest: run.links.pullRequest ?? null,
      neededPackages: run.neededPackages,
      packagesRequest: run.packagesRequest ?? null,
      fix: run.fixRun ?? null,
      sync: run.syncRun ?? null,
      gateReasons: run.gateReasons,
      verification: run.verification,
      summary: run.summary?.slice(0, 2_000) ?? null,
    }),
  };
}
