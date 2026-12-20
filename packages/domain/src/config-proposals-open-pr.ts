import {
  AGENT_CONFIG_ENTITY,
  ConfigProposalDiff,
  type CodeHost,
  type ConfigChange,
  type ConfigChangeDecision,
  type ConfigChangeStore,
  type ConfigDecisionResult,
  type EventActor,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import { appendRules, ruleText, rulesBranch, rulesPullRequest } from "./config-proposals-pr";
import { DomainError } from "./errors";

/**
 * Opening an accepted proposal's rules PR (AI-540), shared by an inline accept and the queued
 * accept's callback (AI-897).
 */

/**
 * The review procedures' catch-all finding kind ("other" when no category fits). Repeats of it
 * teach nothing, so it is never proposed (AI-540).
 */
export const CATCH_ALL_KIND = "other";

/** What accepting needs of the code host (AI-540): the App opens the rules PR. */
export type RulesCodeHost = Pick<CodeHost, "getRepo" | "readFile" | "proposeFile">;

/** The changes' rules, checked before any GitHub call: file text, one file, GitHub connected. */
export function rulesOf(changes: readonly ConfigChange[], codeHost: RulesCodeHost | null) {
  const parsed = changes.map((change) => {
    const diff = ConfigProposalDiff.safeParse(change.diff);
    if (change.entity !== AGENT_CONFIG_ENTITY || !diff.success) {
      throw new DomainError("invalid_field", `config change ${change.id} proposes no file text`);
    }
    // A pending catch-all proposal from before AI-540 teaches no rule: reject it instead.
    if (diff.data.kind === CATCH_ALL_KIND) {
      throw new DomainError("invalid_field", `kind ${CATCH_ALL_KIND} makes no rule: reject it`);
    }
    return { change, diff: diff.data };
  });
  const [first] = parsed;
  if (!first) throw new DomainError("invalid_field", "no config change named");
  const file = first.diff.file;
  if (parsed.some((p) => p.diff.file !== file)) {
    throw new DomainError("invalid_field", "Accept all covers changes to one file");
  }
  if (!codeHost) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
  return { parsed, first, file, codeHost };
}

type Store = Pick<ConfigChangeStore, "get" | "decide" | "setPrOpening">;

/**
 * Records the decision on each change. Each on its own: once the PR is open, one failed mark
 * (decided meanwhile, a store error) must not hide the PR or leave the rest unmarked. Failures
 * are logged and left out.
 */
export async function markDecided(
  store: Store,
  changes: readonly ConfigChange[],
  {
    decision,
    actor,
    at,
    pullRequest,
  }: {
    decision: ConfigChangeDecision;
    actor: EventActor;
    at: string;
    pullRequest: ConfigChange["pullRequest"];
  },
): Promise<ConfigDecisionResult> {
  const decided: ConfigChange[] = [];
  const failed: string[] = [];
  for (const change of changes) {
    try {
      decided.push(await store.decide(change.id, decision, actor, at, pullRequest));
    } catch (err) {
      // Only once a PR is open: before that (a reject, or nothing new) a failure fails the call.
      if (pullRequest === null) throw err;
      failed.push(change.id);
      log("config change not marked", { id: change.id, error: String(err) });
    }
  }
  log("config change decided", {
    ids: changes.map((c) => c.id),
    projectId: changes[0]?.projectId ?? null,
    decision,
    actor,
    failed,
    pullRequest: pullRequest?.number ?? null,
  });
  return { changes: decided, pullRequest, failed };
}

/**
 * AI-897 (ADR-0300): claims each change (`prOpening`) and queues the callback that opens their
 * PR; the claimed changes, or null (claims cleared, logged) when the queue call failed: the
 * caller opens it inline.
 */
export async function queueAccept(
  store: Store,
  queue: Pick<WatchdogQueue, "scheduleCheck">,
  changes: readonly ConfigChange[],
  { projectId, actor, at }: { projectId: string; actor: EventActor; at: string },
): Promise<ConfigChange[] | null> {
  const ids = changes.map((c) => c.id);
  const [changeId] = ids;
  if (!changeId) return null;
  const opening = { ids, by: actor, queuedAt: at, error: null };
  const claimed: ConfigChange[] = [];
  for (const change of changes) claimed.push(await store.setPrOpening(change.id, opening));
  try {
    await queue.scheduleCheck({ kind: "config_accept", projectId, changeId, at });
    log("config change accept queued", { ids, projectId });
    return claimed;
  } catch (err) {
    log("config change accept not queued: running inline", { ids, error: String(err) });
    await Promise.allSettled(changes.map((c) => store.setPrOpening(c.id, null)));
    return null;
  }
}

/**
 * The queued accept's callback (AI-897): `open` opens the PR for the batch `changeId` was
 * claimed in, as the actor who accepted, then `mark` marks each accepted. A change that isn't
 * pending with a live claim in this project does nothing (a replay). A failure is recorded on
 * each change for Andy's retry and never thrown, so the queue doesn't open it again on its own.
 */
export async function finishQueuedAccept(
  store: Store,
  projectId: string,
  changeId: string,
  open: (batch: ConfigChange[], actor: EventActor) => Promise<ConfigChange["pullRequest"]>,
  mark: (
    batch: ConfigChange[],
    actor: EventActor,
    pr: ConfigChange["pullRequest"],
  ) => Promise<unknown>,
): Promise<"opened" | "not_queued" | "failed"> {
  const change = await store.get(changeId);
  const opening = change?.prOpening;
  if (!change || change.projectId !== projectId || change.status !== "pending") {
    return "not_queued";
  }
  if (!opening || opening.error !== null) return "not_queued";
  const found = await Promise.all(opening.ids.map((id) => store.get(id)));
  const batch = found.filter(
    (c): c is ConfigChange =>
      c !== null &&
      c.status === "pending" &&
      c.projectId === projectId &&
      c.prOpening?.queuedAt === opening.queuedAt,
  );
  let pullRequest: ConfigChange["pullRequest"];
  try {
    pullRequest = await open(batch, opening.by);
  } catch (err) {
    const reason = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    log("queued config change accept failed", { projectId, changeId, error: reason });
    await Promise.allSettled(
      batch.map((c) => store.setPrOpening(c.id, { ...opening, error: reason })),
    );
    return "failed";
  }
  await mark(batch, opening.by, pullRequest);
  return "opened";
}

function log(message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "config-proposals", ...fields }),
  );
}

/** Opens the App's PR adding the changes' rules to their one file; null when none is new. */
export async function openRulesPr(
  tracker: Pick<WorkTracker, "getProject">,
  host: RulesCodeHost | null,
  changes: readonly ConfigChange[],
  by: "Andy" | "Autopilot",
): Promise<ConfigChange["pullRequest"]> {
  const { parsed, first, file, codeHost } = rulesOf(changes, host);
  const project = first.change.projectId ? await tracker.getProject(first.change.projectId) : null;
  if (!project) throw new DomainError("invalid_reference", "the change's project is gone");
  const repoName = project.repos[0];
  const repo = repoName ? await codeHost.getRepo(repoName) : null;
  if (!repo) {
    throw new DomainError("invalid_repo", `project ${project.key} has no repo with the App`);
  }
  const current = await codeHost.readFile(repo.fullName, file, repo.defaultBranch);
  const { content, added } = appendRules(
    current,
    parsed.map((p) => ruleText(p.diff)),
  );
  if (added.length === 0) return null;
  const branch = rulesBranch(parsed.map((p) => p.change.id));
  let pr;
  try {
    pr = await codeHost.proposeFile(repo.fullName, {
      branch,
      path: file,
      content,
      ...rulesPullRequest(project.key, file, parsed, by),
    });
  } catch (err) {
    // Only the host's branch-exists answer (422 "Reference already exists", as the baseline
    // PR); any other refusal, a 422 included, is thrown as it is.
    if (/already exists/i.test((err as { message?: string }).message ?? "")) {
      throw new DomainError(
        "not_acceptable",
        `branch ${branch} already exists in ${repo.fullName}: its PR is open, or was closed without deleting the branch`,
      );
    }
    throw err;
  }
  if (!pr) throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
  return { number: pr.number, url: pr.url };
}
