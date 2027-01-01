import {
  CheckConclusion,
  CodeHostEvent,
  type CheckStatus,
  type PullRequestChange,
  type CodeHostEvent as CodeHostEventType,
  RepoName,
  Timestamp,
  descriptionFirstLine,
} from "@andy/contracts";
import { verify } from "@octokit/webhooks-methods";
import { z } from "zod";

/**
 * GitHub webhook intake (ADR-0041): signature check and payload → CodeHostEvent mapping.
 * Payloads are untrusted until the signature checks out, and only the fields below are kept.
 */

/** Events the control plane records. `ping` (sent when the hook is created) is acknowledged. */
export const RECORDED_EVENTS = ["pull_request", "check_run", "workflow_run", "push"] as const;
export type RecordedEvent = (typeof RECORDED_EVENTS)[number];

export function isRecordedEvent(name: string): name is RecordedEvent {
  return (RECORDED_EVENTS as readonly string[]).includes(name);
}

/** Thrown when a correctly signed payload doesn't have the shape we expect. */
export class WebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookPayloadError";
  }
}

/** HMAC-SHA256 check of `X-Hub-Signature-256` over the raw body (constant-time compare). */
export async function verifySignature(
  secret: string,
  rawBody: string,
  signature: string | undefined,
): Promise<boolean> {
  if (!signature?.startsWith("sha256=")) return false;
  try {
    return await verify(secret, rawBody, signature);
  } catch {
    return false; // malformed signature header
  }
}

const RepositoryPayload = z.object({ repository: z.object({ full_name: z.string() }) });

/** The repo a payload is about, or null if it names none. */
export function webhookRepo(payload: unknown): string | null {
  const parsed = RepositoryPayload.safeParse(payload);
  return parsed.success ? parsed.data.repository.full_name : null;
}

const cap = (s: string, n = 256) => (s.length > n ? s.slice(0, n) : s);
/** A branch name kept whole or not at all: a cut one could pass for another branch (AI-574). */
const capBranch = (s: string | null | undefined) => (s && s.length <= 256 ? s : null);

const status = (s: string): CheckStatus =>
  s === "completed" ? "completed" : s === "in_progress" ? "in_progress" : "queued";

/** Conclusions we don't know (GitHub adds some over time) become "other". */
const conclusion = (c: string | null | undefined) =>
  c == null ? null : CheckConclusion.catch("other").parse(c);

const PullRequestPayload = z.object({
  action: z.string(),
  repository: z.object({ default_branch: z.string().nullish() }).nullish(),
  sender: z.object({ login: z.string(), type: z.string().nullish() }).nullish(),
  /** The label a `labeled` or `unlabeled` event is about. */
  label: z.object({ name: z.string() }).nullish(),
  /** What an `edited` event changed: a key per changed field. */
  changes: z.object({ body: z.unknown().optional() }).nullish(),
  pull_request: z.object({
    number: z.number(),
    state: z.string(),
    merged: z.boolean().nullish(),
    merge_commit_sha: z.string().nullish(),
    draft: z.boolean().nullish(),
    title: z.string(),
    body: z.string().nullish(),
    head: z.object({
      ref: z.string(),
      sha: z.string(),
      // null when the fork was deleted
      repo: z.object({ full_name: z.string() }).nullish(),
    }),
    base: z.object({ ref: z.string(), sha: z.string().nullish() }),
    html_url: z.string(),
    updated_at: z.string().nullish(),
    labels: z.array(z.object({ name: z.string() })).nullish(),
  }),
});
type PullRequestPayload = z.infer<typeof PullRequestPayload>;

const CheckRunPayload = z.object({
  action: z.string(),
  check_run: z.object({
    id: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullish(),
    head_sha: z.string(),
    html_url: z.string(),
    pull_requests: z.array(z.object({ number: z.number() })).default([]),
    check_suite: z.object({ head_branch: z.string().nullish() }).nullish(),
  }),
});

const WorkflowRunPayload = z.object({
  action: z.string(),
  workflow_run: z.object({
    id: z.number(),
    name: z.string().nullish(),
    event: z.string(),
    status: z.string().nullish(),
    conclusion: z.string().nullish(),
    head_branch: z.string().nullish(),
    head_sha: z.string(),
    html_url: z.string(),
    path: z.string().nullish(),
    head_repository: z.object({ full_name: z.string() }).nullish(),
    run_started_at: z.string().nullish(),
    updated_at: z.string().nullish(),
  }),
  repository: z.object({ default_branch: z.string().nullish() }).nullish(),
});

/** Only branch pushes are kept; tags and deletions are dropped by the caller (`isBranchPush`). */
const PushPayload = z.object({
  ref: z.string(),
  after: z.string(),
  deleted: z.boolean().nullish(),
  repository: z.object({ default_branch: z.string().nullish() }).nullish(),
});

const BRANCH_REF = /^refs\/heads\/(.{1,256})$/;

/** Whether a push payload moved a branch (not a tag, not a deletion), so it is worth recording. */
export function isBranchPush(payload: unknown): boolean {
  const parsed = PushPayload.safeParse(payload);
  return (
    parsed.success &&
    BRANCH_REF.test(parsed.data.ref) &&
    !parsed.data.deleted &&
    /^[0-9a-f]{40}$/.test(parsed.data.after) &&
    !/^0{40}$/.test(parsed.data.after)
  );
}

export interface DeliveryMeta {
  event: RecordedEvent;
  deliveryId: string;
  projectId: string;
  receivedAt: string;
}

/** The pull request actions whose sender and time are kept (AI-1519). */
const CHANGE_ACTIONS = new Set(["labeled", "unlabeled", "edited", "synchronize"]);

/**
 * Who sent the event. GitHub fills `sender` itself: a workflow's own token is always
 * `github-actions[bot]`, whoever started the workflow. Anything unclear is a bot, which may do
 * the least.
 */
function changeBy(sender: PullRequestPayload["sender"], repo: string): PullRequestChange["by"] {
  if (sender?.type !== "User" || sender.login.endsWith("[bot]")) return "bot";
  const owner = repo.split("/")[0] ?? "";
  return sender.login.toLowerCase() === owner.toLowerCase() ? "owner" : "person";
}

/** AI-1519: the `change` of a label, edit or push event; empty for every other action. */
function changeOf(
  payload: PullRequestPayload,
  base: { repo: string; receivedAt: string },
): { change?: PullRequestChange } {
  if (!CHANGE_ACTIONS.has(payload.action)) return {};
  const at = Date.parse(payload.pull_request.updated_at ?? "");
  return {
    change: {
      by: changeBy(payload.sender, base.repo),
      at: Number.isNaN(at) ? base.receivedAt : new Date(at).toISOString(),
      label: payload.label ? cap(payload.label.name, 100) : null,
      description: payload.action === "edited" && payload.changes?.body != null,
      labels: (payload.pull_request.labels ?? []).slice(0, 100).map((l) => cap(l.name, 100)),
    },
  };
}

/** Maps a verified payload of a recorded event type onto the domain record. */
export function toCodeHostEvent(meta: DeliveryMeta, payload: unknown): CodeHostEventType {
  const repo = webhookRepo(payload);
  if (!repo) throw new WebhookPayloadError("payload has no repository");
  const base = {
    deliveryId: meta.deliveryId,
    projectId: meta.projectId,
    repo,
    receivedAt: meta.receivedAt,
  };
  const result = CodeHostEvent.safeParse(build(meta.event, base, payload));
  if (!result.success) throw new WebhookPayloadError(`unexpected ${meta.event} payload`);
  return result.data;
}

/** A value nothing else depends on: one the schema refuses reads as null, not as a refused event. */
function orNull<T>(schema: z.ZodType<T>, value: unknown): T | null {
  return schema.safeParse(value).data ?? null;
}

function build(
  event: RecordedEvent,
  base: { repo: string; receivedAt: string },
  payload: unknown,
): unknown {
  switch (event) {
    case "pull_request": {
      const parsed = parse(PullRequestPayload, payload, event);
      const { action, pull_request: pr, repository } = parsed;
      const { repo } = base;
      const defaultBranch = repository?.default_branch;
      return {
        ...base,
        kind: event,
        action: cap(action, 64),
        pullRequest: {
          number: pr.number,
          state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
          draft: pr.draft ?? false,
          title: cap(pr.title),
          // Only the description's first line is kept: it may carry the ticket key (AI-14).
          bodyFirstLine: descriptionFirstLine(pr.body),
          fromFork: pr.head.repo?.full_name !== repo,
          intoDefaultBranch: pr.base.ref === defaultBranch,
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          baseRef: pr.base.ref,
          // AI-944: the base commit an eval case recorded from this PR starts from.
          ...(/^[0-9a-f]{40}$/.test(pr.base.sha ?? "") ? { baseSha: pr.base.sha } : {}),
          url: pr.html_url,
          // Only a merge's commit (AI-188); GitHub also fills it with a test merge while open.
          ...(pr.merged && /^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? "")
            ? { mergeSha: pr.merge_commit_sha }
            : {}),
        },
        ...changeOf(parsed, base),
      };
    }
    case "check_run": {
      const { action, check_run: run } = parse(CheckRunPayload, payload, event);
      return {
        ...base,
        kind: event,
        action: cap(action, 64),
        checkRun: {
          id: String(run.id),
          name: cap(run.name),
          status: status(run.status),
          conclusion: conclusion(run.conclusion),
          headSha: run.head_sha,
          url: run.html_url,
          pullRequestNumbers: run.pull_requests.map((p) => p.number),
          headBranch: capBranch(run.check_suite?.head_branch),
        },
      };
    }
    case "workflow_run": {
      const { action, workflow_run: run, repository } = parse(WorkflowRunPayload, payload, event);
      const branch = run.head_branch ?? null;
      return {
        ...base,
        kind: event,
        action: cap(action, 64),
        workflowRun: {
          id: String(run.id),
          name: cap(run.name ?? ""),
          trigger: run.event,
          status: status(run.status ?? "queued"),
          conclusion: conclusion(run.conclusion),
          headBranch: branch,
          headSha: run.head_sha,
          url: run.html_url,
          // AI-726: which workflow, and whether it ran on the default branch (deploy fixes).
          ...(run.path ? { path: cap(run.path, 300) } : {}),
          onDefaultBranch: branch !== null && branch === repository?.default_branch,
          // AI-1515: whose code it ran and when, for deploys recorded from the event.
          headRepo: orNull(RepoName, run.head_repository?.full_name),
          startedAt: orNull(Timestamp, run.run_started_at),
          // The run's last change; on a completed run that is when it finished.
          finishedAt: run.status === "completed" ? orNull(Timestamp, run.updated_at) : null,
        },
      };
    }
    case "push": {
      const { ref, after, repository } = parse(PushPayload, payload, event);
      const branch = BRANCH_REF.exec(ref)?.[1] ?? "";
      return {
        ...base,
        kind: event,
        action: "pushed",
        push: {
          branch,
          headSha: after,
          defaultBranch: branch !== "" && branch === repository?.default_branch,
        },
      };
    }
  }
}

function parse<S extends z.ZodType>(schema: S, payload: unknown, event: string): z.infer<S> {
  const result = schema.safeParse(payload);
  if (!result.success) throw new WebhookPayloadError(`unexpected ${event} payload`);
  return result.data;
}
