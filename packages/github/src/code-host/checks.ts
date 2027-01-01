import {
  AlertSeverity,
  AlertThresholds,
  CheckAnnotation,
  CommitCheck,
  HeadCheck,
  RequiredCheck,
  ReviewCheckReason,
  WorkflowJob,
  type Listing,
  type NewAlerts,
  REVIEW_BOT_LOGIN,
  REVIEW_DEFERRED_LABEL,
  REVIEW_COMMENT_PAGES,
  REVIEW_OVERRIDE_LABELS,
  type ReviewOverrideLabel,
} from "@andy/contracts";
import { toConclusion, PER_PAGE, FULL_SHA, TtlCache, type RepoClient } from "./base";
import { ReposHost } from "./repos";

/** Pages of check runs read per commit (AI-530): a busy main's head carries more than 100. */
const MAX_CHECK_PAGES = 5;
/** Names read one by one per commit (AI-530); more comes back incomplete. */
const MAX_NAMED_CHECKS = 30;
/** AI-574: how long a branch's required checks are reused (rules change rarely; a merge re-judges). */
export const REQUIRED_CHECKS_CACHE_MS = 60_000;

/** Most bytes of a check's log read before it is given up (ADR-0028). */
export const MAX_CHECK_LOG_BYTES = 20 * 1024 * 1024;

/** The end of a response body, read as a stream; "" when it failed or is over the byte cap. */
async function readTail(res: Response, maxChars: number): Promise<string> {
  if (!res.ok || !res.body) return "";
  // A character is at most 4 bytes, so the last maxChars characters are within this many bytes.
  const keep = maxChars * 4;
  let tail = new Uint8Array(0);
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CHECK_LOG_BYTES) {
      await reader.cancel();
      return "";
    }
    const joined = new Uint8Array(Math.min(keep, tail.byteLength + value.byteLength));
    const all = tail.byteLength + value.byteLength;
    const skip = all - joined.byteLength;
    if (skip < tail.byteLength) {
      joined.set(tail.subarray(skip), 0);
      joined.set(value, tail.byteLength - skip);
    } else {
      joined.set(value.subarray(skip - tail.byteLength), 0);
    }
    tail = joined;
  }
  return new TextDecoder().decode(tail);
}

/**
 * AI-1484: the new alerts a code scanning check run's title names, e.g. "2 new alerts including 2
 * medium severity security vulnerabilities". GitHub passes that run unless one is high, critical
 * or an error, so its conclusion doesn't say whether the branch's rule blocks. Undefined: none.
 */
export function newAlertsIn(title: string | null | undefined): NewAlerts | undefined {
  const total = /^([1-9]\d{0,5}) new alerts?\b/i.exec(title ?? "")?.[1];
  if (!title || !total) return undefined;
  const named = title.matchAll(/\b[1-9]\d{0,5} (critical|high|medium|low|error|warning|note)/gi);
  const severities = new Set([...named].map((m) => AlertSeverity.parse(m[1]?.toLowerCase())));
  return { total: Number(total), severities: [...severities] };
}

/** AI-1520: the reason `postCheck` left on a run; another app's own id isn't one of them. */
function reasonOf(externalId: string | null | undefined): Pick<HeadCheck, "reason"> {
  const reason = ReviewCheckReason.safeParse(externalId).data;
  return reason ? { reason } : {};
}

/** Null for a log or run GitHub says isn't there (404) or has expired (410); other errors throw. */
async function goneAsNull<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404 || status === 410) return null;
    throw err;
  }
}

/** Check runs, their logs, posted checks, review comments and required checks. */
export class ChecksHost extends ReposHost {
  private readonly requiredChecks = new TtlCache<RequiredCheck[]>(this.now);

  async listHeadChecks(
    fullName: string,
    sha: string,
    names?: readonly string[],
  ): Promise<Listing<HeadCheck>> {
    const client = await this.repoClient(fullName);
    if (!client) return { items: [], complete: true };
    if (names === undefined) return this.readCheckRuns(client, sha, undefined);
    // One small query per name (AI-530): a busy commit's full listing outgrows any page cap.
    const wanted = [...new Set(names)];
    if (wanted.length > MAX_NAMED_CHECKS) return { items: [], complete: false };
    const listings = await Promise.all(wanted.map((name) => this.readCheckRuns(client, sha, name)));
    return {
      items: listings.flatMap((l) => l.items),
      complete: listings.every((l) => l.complete),
    };
  }

  private async readCheckRuns(
    client: RepoClient,
    sha: string,
    checkName: string | undefined,
  ): Promise<Listing<HeadCheck>> {
    // Keyed by run id: a run created or re-run mid-read shifts the pages, so one can repeat.
    const byId = new Map<number | bigint, HeadCheck>();
    const listing = (complete: boolean) => ({ items: [...byId.values()], complete });
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
        {
          ...client.repo,
          ref: sha,
          filter: "latest",
          per_page: PER_PAGE,
          page,
          ...(checkName === undefined ? {} : { check_name: checkName }),
        },
      );
      for (const c of res.data.check_runs) {
        const newAlerts = newAlertsIn((c as { output?: { title?: string | null } }).output?.title);
        byId.set(
          c.id,
          HeadCheck.parse({
            name: c.name.slice(0, 256),
            status: c.status === "completed" || c.status === "in_progress" ? c.status : "queued",
            conclusion: c.conclusion ? toConclusion(c.conclusion) : null,
            sourceId: c.app ? String(c.app.id) : null,
            id: c.id,
            url: c.html_url?.startsWith("https://") ? c.html_url : undefined,
            ...(c.completed_at ? { completedAt: new Date(c.completed_at).toISOString() } : {}),
            ...(newAlerts ? { newAlerts } : {}),
            ...reasonOf(c.external_id),
          }),
        );
      }
      // Complete only when every page was full up to the total and no run repeated: a short page
      // or a repeat means runs moved between pages, so one may be missing.
      const read = (page - 1) * PER_PAGE + res.data.check_runs.length;
      if (read >= res.data.total_count) return listing(byId.size === read);
      if (res.data.check_runs.length < PER_PAGE) return listing(false);
    }
    return listing(false);
  }

  /** One page of the check run's annotations (AI-548); a missing check answers null. */
  async checkAnnotations(fullName: string, checkId: number): Promise<CheckAnnotation[] | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
        ...client.repo,
        check_run_id: checkId,
        per_page: 50,
      }),
    );
    if (!res) return null;
    return res.data.slice(0, 50).map((a) =>
      CheckAnnotation.parse({
        title: (a.title ?? "").slice(0, 256),
        message: (a.message ?? "").slice(0, 1000),
        ...(a.path ? { path: a.path.slice(0, 500) } : {}),
        ...(a.start_line > 0 ? { line: a.start_line } : {}),
      }),
    );
  }

  async checkLog(fullName: string, checkId: number, maxChars: number): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // An Actions check run's id is its job's id. Any failure (another app's check, an expired or
    // oversized log) falls back to the check's own summary.
    const log = await this.jobLog(client, checkId, maxChars).catch(() => null);
    if (log !== null) return log;
    const check = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}", {
        ...client.repo,
        check_run_id: checkId,
      }),
    );
    const out = check?.data.output;
    const text = [out?.title, out?.summary, out?.text].filter(Boolean).join("\n\n");
    return text.trim() === "" ? null : text.slice(-maxChars);
  }

  /**
   * The end of a job's log, or null. GitHub answers with a redirect to the log file: it is read as
   * a stream, keeping only the end, and dropped past MAX_CHECK_LOG_BYTES (ADR-0028: the PR's or
   * the task's own code writes the log). Null only when there is no log to read; a failed read
   * throws with its `status`, so the caller can tell it from a missing log (AI-1468).
   */
  private async jobLog(
    client: RepoClient,
    jobId: number,
    maxChars: number,
  ): Promise<string | null> {
    const signal = AbortSignal.timeout(20_000);
    const res = await goneAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
        ...client.repo,
        job_id: jobId,
        request: { signal, redirect: "manual" },
      }),
    );
    if (!res) return null;
    const location = res.headers.location;
    const text =
      typeof location === "string" && location.startsWith("https://")
        ? await this.logFile(location, signal, maxChars)
        : typeof res.data === "string"
          ? res.data
          : "";
    return text.trim() === "" ? null : text.slice(-maxChars);
  }

  /**
   * The end of a log file; "" when the file store refuses it (an expired link). An outage there, a
   * lost connection or the timeout throws with a `status`, as GitHub's own client does.
   */
  private async logFile(url: string, signal: AbortSignal, maxChars: number): Promise<string> {
    let status = 500;
    let cause: unknown;
    try {
      const res = await (this.request.fetch ?? fetch)(url, { signal });
      const passing = res.status >= 500 || res.status === 408 || res.status === 429;
      if (!passing) return await readTail(res, maxChars);
      status = res.status;
    } catch (err) {
      cause = err;
    }
    throw Object.assign(new Error("the log file couldn't be read", { cause }), { status });
  }

  /** AI-1495: one page of the run's latest jobs; an agent task's workflow has under ten. */
  async listRunJobs(fullName: string, runId: string): Promise<WorkflowJob[] | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const client = await this.repoClient(fullName);
    const jobs = client ? await this.latestJobs(client, runId) : null;
    if (!jobs) return null;
    return jobs.map((j) =>
      WorkflowJob.parse({
        name: j.name.slice(0, 500),
        // `waiting` (an environment approval), `pending` and `requested` don't wait for a runner.
        status:
          j.status === "queued" || j.status === "in_progress" || j.status === "completed"
            ? j.status
            : "held",
        skipped: j.conclusion === "skipped",
        createdAt: j.created_at ? new Date(j.created_at).toISOString() : null,
      }),
    );
  }

  private async latestJobs(client: RepoClient, runId: string) {
    const res = await goneAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", {
        ...client.repo,
        run_id: Number(runId),
        filter: "latest",
        per_page: PER_PAGE,
      }),
    );
    return res ? res.data.jobs : null;
  }

  /**
   * AI-647: one page of the run's latest jobs, then the first failed job's log (else the last
   * job's; with `name`, that job's only): two calls and the log file. Null when the run, the
   * job or its log isn't there; a failed read throws.
   */
  async workflowRunLog(
    fullName: string,
    runId: string,
    maxChars: number,
    name?: string,
  ): Promise<string | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const jobs = (await this.latestJobs(client, runId)) ?? [];
    // A job of a called workflow is listed as "<calling job> / <job>".
    const job =
      name === undefined
        ? (jobs.find((j) => j.conclusion === "failure") ?? jobs.at(-1))
        : jobs.find((j) => j.name === name || j.name.endsWith(` / ${name}`));
    return job ? this.jobLog(client, Number(job.id), maxChars) : null;
  }

  async rerunCheck(fullName: string, checkId: number): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // An Actions check run's id is its job's id: re-running the job re-runs the check (and the
    // jobs that need it). GitHub refuses another app's check, or a job whose run is still busy.
    try {
      await client.octokit.request("POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun", {
        ...client.repo,
        job_id: checkId,
      });
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403 || status === 404 || status === 409 || status === 422) return false;
      throw err;
    }
  }

  async postCheck(fullName: string, sha: string, check: CommitCheck): Promise<boolean> {
    if (!FULL_SHA.test(sha)) throw new Error("unexpected commit sha");
    const c = CommitCheck.parse(check);
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // Each post is a new check run on the commit; GitHub shows (and branch rules read) the newest
    // run of a name, so no run id is stored. Needs the App's Checks write permission.
    await client.octokit.request("POST /repos/{owner}/{repo}/check-runs", {
      ...client.repo,
      name: c.name,
      head_sha: sha,
      status: c.status,
      ...(c.conclusion ? { conclusion: c.conclusion } : {}),
      ...(c.detailsUrl ? { details_url: c.detailsUrl } : {}),
      ...(c.reason ? { external_id: c.reason } : {}),
      output: { title: c.title, summary: c.summary },
    });
    return true;
  }

  /**
   * The newest comment by `login` that starts with `marker`, oldest first over at most
   * `REVIEW_COMMENT_PAGES` pages; undefined when there is none, null when the PR isn't known.
   */
  private async commentBy(client: RepoClient, number: number, login: string, marker: string) {
    let found: { id: number; body: string } | undefined;
    for (let page = 1; page <= REVIEW_COMMENT_PAGES; page++) {
      const res = await this.notFoundAsNull(() =>
        client.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
          ...client.repo,
          issue_number: number,
          per_page: PER_PAGE,
          page,
        }),
      );
      if (!res) return null;
      for (const c of res.data) {
        const body = c.body ?? "";
        if (c.user?.login === login && body.startsWith(marker)) found = { id: Number(c.id), body };
      }
      if (res.data.length < PER_PAGE) break;
    }
    return found;
  }

  async reviewComment(
    fullName: string,
    number: number,
    marker: string,
    maxChars: number,
  ): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client || marker === "") return null;
    const found = await this.commentBy(client, number, REVIEW_BOT_LOGIN, marker);
    return found ? found.body.slice(-maxChars) : null;
  }

  async putAppComment(
    fullName: string,
    number: number,
    marker: string,
    body: string,
  ): Promise<boolean> {
    if (marker === "" || !body.startsWith(marker)) {
      throw new Error("the comment doesn't start with its marker");
    }
    const client = await this.repoClient(fullName);
    if (!client) return false;
    const own = await this.commentBy(client, number, `${this.credentials.slug}[bot]`, marker);
    if (own === null) return false;
    const written = await this.notFoundAsNull(async () =>
      own
        ? client.octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
            ...client.repo,
            comment_id: own.id,
            body,
          })
        : client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
            ...client.repo,
            issue_number: number,
            body,
          }),
    );
    return written !== null;
  }

  async markReviewDeferred(fullName: string, number: number, comment: string): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // The comment first: the label's run reads it to name the follow-up tickets (ADR-0481).
    const posted = await this.notFoundAsNull(() =>
      client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...client.repo,
        issue_number: number,
        body: comment,
      }),
    );
    if (!posted) return false;
    const labelled = await this.notFoundAsNull(() =>
      client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...client.repo,
        issue_number: number,
        labels: [REVIEW_DEFERRED_LABEL],
      }),
    );
    return labelled !== null;
  }

  async removeReviewLabels(
    fullName: string,
    number: number,
    labels: readonly ReviewOverrideLabel[],
  ): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    for (const name of REVIEW_OVERRIDE_LABELS.filter((l) => labels.includes(l))) {
      // 404: the label isn't on the pull request, which is what was asked for.
      await this.notFoundAsNull(() =>
        client.octokit.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
          ...client.repo,
          issue_number: number,
          name,
        }),
      );
    }
    return true;
  }

  async listRequiredChecks(fullName: string, branch: string): Promise<RequiredCheck[]> {
    const key = `${fullName.toLowerCase()}#${branch}`;
    const cached = this.requiredChecks.get(key);
    if (cached) return [...cached];
    const client = await this.repoClient(fullName);
    if (!client) return [];
    const res = await client.octokit.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
      ...client.repo,
      branch,
      per_page: PER_PAGE,
    });
    const required = res.data.flatMap((rule) => {
      if (rule.type === "required_status_checks") {
        return rule.parameters!.required_status_checks.map((c) =>
          RequiredCheck.parse({
            name: c.context,
            sourceId: c.integration_id === undefined ? null : String(c.integration_id),
          }),
        );
      }
      // AI-1124: a code_scanning rule blocks the merge on its tool's results, reported as a check
      // run named after the tool (e.g. `CodeQL`) by GitHub's own code scanning reporter.
      if (rule.type === "code_scanning") {
        return (rule.parameters?.code_scanning_tools ?? []).map((t) => {
          // AI-1484: a threshold GitHub adds later is left out, so it never breaks the read.
          const blocksOn = AlertThresholds.safeParse({
            security: t.security_alerts_threshold,
            other: t.alerts_threshold,
          }).data;
          return RequiredCheck.parse({
            name: t.tool,
            sourceId: null,
            codeScanning: true,
            ...(blocksOn ? { blocksOn } : {}),
          });
        });
      }
      return [];
    });
    this.requiredChecks.set(key, required, REQUIRED_CHECKS_CACHE_MS);
    return required;
  }
}
