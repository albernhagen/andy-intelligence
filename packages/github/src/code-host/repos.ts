import {
  AGENT_TOKEN_SECRET,
  AgentTokenTarget,
  AppAccess,
  type AgentTokenDelete,
  type AgentTokenWrite,
  assertSettingSubpath,
  assertSettingWrite,
  type RepoSettingMethod,
  type Repo,
  RepoName,
  RepoToken,
  RunApproval,
  WaitingWorkflowRun,
  WorkflowDispatch,
  WorkflowRun,
  type RepoSettingRead,
  DependencyAlertSeverity,
  HostDependencyAlert,
  type DependencyAlertListing,
  type ImageScanListing,
} from "@andy/contracts";
import {
  IMAGE_SCAN_ARTIFACT,
  IMAGE_SCAN_FILE,
  IMAGE_SCAN_FILE_MAX,
  IMAGE_SCAN_PAGES,
  IMAGE_SCAN_ZIP_MAX,
  pickImageScanArtifact,
  readZipEntry,
  toImageScanListing,
} from "../image-scan";
import { sealSecret } from "../seal";
import { CodeHostBase, MAX_CACHE_ENTRIES, grantedPermissions, toConclusion, toRepo } from "./base";

/** A workflow file name in `.github/workflows/`, e.g. `agent-run.yml`. */
const WORKFLOW_FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;

/** Caps on listing (ADR-0028): installations scanned and repos returned. */
const MAX_INSTALLATIONS = 10;
const MAX_REPOS = 100;

type GitHubAlert = {
  number?: unknown;
  html_url?: unknown;
  dependency?: { package?: { name?: unknown; ecosystem?: unknown }; manifest_path?: unknown };
  security_advisory?: {
    ghsa_id?: unknown;
    cve_id?: unknown;
    summary?: unknown;
    severity?: unknown;
  };
  security_vulnerability?: {
    severity?: unknown;
    first_patched_version?: { identifier?: unknown } | null;
  };
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** One alert from the host's answer; null when it lacks what Needs-you shows. */
export function toDependencyAlert(raw: unknown): HostDependencyAlert | null {
  const a = raw as GitHubAlert;
  const severity = DependencyAlertSeverity.safeParse(
    a.security_vulnerability?.severity ?? a.security_advisory?.severity,
  );
  const parsed = HostDependencyAlert.safeParse({
    number: a.number,
    url: a.html_url,
    severity: severity.success ? severity.data : undefined,
    packageName: str(a.dependency?.package?.name),
    ecosystem: str(a.dependency?.package?.ecosystem) ?? "",
    manifestPath: str(a.dependency?.manifest_path),
    advisoryId: str(a.security_advisory?.ghsa_id) ?? "",
    cveId: str(a.security_advisory?.cve_id),
    summary: (str(a.security_advisory?.summary) ?? "").slice(0, 500),
    patchedVersion: str(a.security_vulnerability?.first_patched_version?.identifier),
  });
  return parsed.success ? parsed.data : null;
}

/** Open dependency alerts read per repo: one page (AI-498, ADR-0028). */
const ALERTS_PER_PAGE = 100;

/** Repos, installation tokens, workflow runs, repo settings and security alerts. */
/**
 * AI-1274 (PR 1193 security review): a protection rule write may only name this App, so no
 * other App can become the token's approver.
 */
function assertOwnRule(subpath: string, body: unknown, appId: string): void {
  if (!subpath.endsWith("/deployment_protection_rules")) return;
  if ((body as { integration_id?: unknown }).integration_id !== Number(appId)) {
    throw new Error("a protection rule write names only this App");
  }
}

export class ReposHost extends CodeHostBase {
  /** AI-618: each repo's last read image scan list by artifact id, so an unchanged one isn't downloaded again. */
  private readonly imageScans = new Map<
    string,
    { artifactId: number; listing: ImageScanListing }
  >();

  async listInstalledRepos(): Promise<Repo[]> {
    const installations = await this.octokit.request("GET /app/installations", {
      per_page: MAX_INSTALLATIONS,
    });
    const repos: Repo[] = [];
    for (const installation of installations.data) {
      const granted = grantedPermissions(installation.permissions);
      if (granted) this.grants.set(installation.id, granted);
      const res = await (
        await this.asInstallation(installation.id)
      ).request("GET /installation/repositories", { per_page: MAX_REPOS });
      repos.push(...res.data.repositories.map(toRepo));
    }
    return repos.sort((a, b) => a.fullName.localeCompare(b.fullName)).slice(0, MAX_REPOS);
  }

  async issueRepoToken(
    fullName: string,
    options: { workflows?: boolean } = {},
  ): Promise<RepoToken | null> {
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const res = await this.octokit.request(
      "POST /app/installations/{installation_id}/access_tokens",
      {
        installation_id: installationId,
        repositories: [fullName.split("/")[1]!],
        permissions: {
          contents: "write",
          pull_requests: "write",
          // AI-1281: only for a build whose change touches a workflow file.
          ...(options.workflows ? { workflows: "write" as const } : {}),
        },
      },
    );
    return RepoToken.parse({
      token: res.data.token,
      expiresAt: res.data.expires_at,
      actor: `${this.credentials.slug}[bot]`,
    });
  }

  async dispatchWorkflow(
    fullName: string,
    workflow: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatch | null> {
    if (!WORKFLOW_FILE.test(workflow)) throw new Error(`not a workflow file name: ${workflow}`);
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const [owner, name] = repo.fullName.split("/") as [string, string];
    // Needs the App's Actions write. Only with `return_run_details` does GitHub answer 200 with
    // the new run's ID and URLs; without it, 204 and no body (GitHub changelog 2026-02-19).
    const res = await (
      await this.asInstallation(installationId)
    ).request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
      owner,
      repo: name,
      workflow_id: workflow,
      ref: repo.defaultBranch,
      inputs,
      return_run_details: true,
    });
    const data = res.data as { workflow_run_id?: number; html_url?: string } | undefined;
    if (!data?.workflow_run_id || !data.html_url) {
      throw new Error("GitHub did not return the started run's ID");
    }
    return WorkflowDispatch.parse({ id: String(data.workflow_run_id), url: data.html_url });
  }

  async getWorkflowRun(fullName: string, runId: string): Promise<WorkflowRun | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(async () =>
      (await this.asInstallation(installationId)).request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
        { owner, repo, run_id: Number(runId) },
      ),
    );
    if (!res) return null;
    const r = res.data;
    return WorkflowRun.parse({
      id: String(r.id),
      name: (r.name ?? "").slice(0, 256),
      trigger: r.event,
      status: r.status === "completed" || r.status === "in_progress" ? r.status : "queued",
      conclusion: r.conclusion ? toConclusion(r.conclusion) : null,
      headBranch: r.head_branch ?? null,
      headSha: r.head_sha,
      url: r.html_url,
      // Null for a run whose source repo is gone; the types say it's always there.
      headRepo: (r.head_repository as { full_name: string } | null)?.full_name ?? null,
      // AI-1299: kept on a re-run, so a re-run of a run from before a PR closed stays before it.
      createdAt: r.created_at,
      // AI-1433: for a run of another ref the path may end with `@<ref>`; the file is what counts.
      ...(r.path ? { path: r.path.replace(/@.*$/, "").slice(0, 300) } : {}),
      // The login that started this attempt, so a re-run by anyone else isn't the App's.
      startedByControlPlane: r.triggering_actor?.login === `${this.credentials.slug}[bot]`,
    });
  }

  async hasWorkflowRun(fullName: string, workflow: string, sha: string): Promise<boolean | null> {
    if (!WORKFLOW_FILE.test(workflow)) throw new Error(`not a workflow file name: ${workflow}`);
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs", {
        ...client.repo,
        workflow_id: workflow,
        head_sha: sha,
        per_page: 100,
      }),
    );
    return res ? res.data.workflow_runs.some((r) => r.conclusion !== "skipped") : null;
  }

  async answerRunGate(
    fullName: string,
    runId: string,
    environment: string,
    approved: boolean,
    comment: string,
  ): Promise<boolean> {
    if (!/^[0-9]{1,20}$/.test(runId)) return false;
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return false;
    const [owner, repo] = fullName.split("/") as [string, string];
    try {
      // Needs the App's Deployments write. GitHub keeps at most 1024 characters of the comment.
      await (
        await this.asInstallation(installationId)
      ).request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/deployment_protection_rule", {
        owner,
        repo,
        run_id: Number(runId),
        environment_name: environment,
        state: approved ? "approved" : "rejected",
        comment: comment.slice(0, 1024),
      });
      return true;
    } catch (err) {
      // 404: unknown run; 422: already answered or the environment isn't waiting on us.
      const status = (err as { status?: number }).status;
      if (status === 404 || status === 422) return false;
      throw err;
    }
  }

  async listWaitingRuns(fullName: string, max: number): Promise<WaitingWorkflowRun[] | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/actions/runs", {
        ...client.repo,
        status: "waiting",
        per_page: Math.max(1, Math.min(100, Math.floor(max))),
      }),
    );
    if (!res) return null;
    return res.data.workflow_runs.slice(0, max).map((r) =>
      WaitingWorkflowRun.parse({
        id: String(r.id),
        // The run's last change: when it began waiting, unless something else touched it since.
        waitingSince: r.updated_at,
        prNumbers: [...new Set((r.pull_requests ?? []).map((pr) => pr.number))].slice(0, 100),
      }),
    );
  }

  async listRunGateEnvironments(fullName: string, runId: string): Promise<string[] | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments",
        {
          ...client.repo,
          run_id: Number(runId),
        },
      ),
    );
    if (!res) return null;
    return [...new Set(res.data.flatMap((d) => (d.environment.name ? [d.environment.name] : [])))];
  }

  async listRunApprovals(fullName: string, runId: string): Promise<RunApproval[] | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}/approvals", {
        ...client.repo,
        run_id: Number(runId),
      }),
    );
    if (!res) return null;
    // An answer in a shape we don't know throws, so the secrets check refuses.
    return res.data.map((a) => {
      // The types say there is always a user; a deleted account has none.
      const user = a.user as { login: string; type: string } | null;
      return RunApproval.parse({
        state: a.state,
        environments: a.environments.flatMap((e) => (e.name ? [e.name] : [])),
        by: user?.login ?? null,
        byPerson: user?.type === "User",
      });
    });
  }

  async cancelWorkflowRun(fullName: string, runId: string): Promise<void> {
    const run = await this.getWorkflowRun(fullName, runId);
    if (!run || run.status === "completed") return;
    const installationId = (await this.installationFor(fullName))!;
    const [owner, repo] = fullName.split("/") as [string, string];
    try {
      await (
        await this.asInstallation(installationId)
      ).request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel", {
        owner,
        repo,
        run_id: Number(runId),
      });
    } catch (err) {
      // 409: the run finished in the meantime.
      if ((err as { status?: number }).status !== 409) throw err;
    }
  }

  async appAccess(fullName: string): Promise<AppAccess | null> {
    if (!RepoName.safeParse(fullName).success) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    // With the App's own identity: the installation's accepted permissions and its settings page
    // (a permission asked for but not yet accepted is absent here).
    const res = await this.notFoundAsNull(() =>
      this.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
    );
    if (!res) return null;
    const { permissions, html_url: url } = res.data as {
      permissions?: Record<string, string | undefined>;
      html_url?: string;
    };
    return AppAccess.parse({
      workflows: permissions?.workflows === "write",
      acceptUrl:
        typeof url === "string" && url.startsWith("https://github.com/")
          ? url
          : `https://github.com/settings/installations/${res.data.id}`,
    });
  }

  async readRepoSetting(fullName: string, subpath: string): Promise<RepoSettingRead | null> {
    assertSettingSubpath(subpath);
    const client = await this.repoClient(fullName, "settings");
    if (!client) return null;
    const route = `GET /repos/{owner}/{repo}${subpath === "" ? "" : `/${subpath}`}`;
    try {
      const res = await client.octokit.request(route, client.repo);
      return { status: res.status, data: res.data ?? null };
    } catch (err) {
      const e = err as { status?: number; response?: { data?: unknown } };
      if (typeof e.status !== "number" || e.status < 400) throw err;
      return { status: e.status, data: e.response?.data ?? null };
    }
  }

  /**
   * One baseline settings write (AI-429, ADR-0173): only what `assertSettingWrite` allows. A
   * refusal (4xx) comes back as its status, so a missing administration grant reads as 403.
   */
  async writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ): Promise<RepoSettingRead | null> {
    assertSettingWrite(method, subpath, body);
    assertOwnRule(subpath, body, this.credentials.appId);
    if (fullName.toLowerCase() === this.settingsWriteRefused) {
      throw new Error("settings writes never target the platform files source repo");
    }
    const client = await this.repoClient(fullName, "settings");
    if (!client) return null;
    const route = `${method} /repos/{owner}/{repo}${subpath === "" ? "" : `/${subpath}`}`;
    try {
      const params =
        body !== undefined && body !== null && typeof body === "object" && !Array.isArray(body)
          ? { ...(body as Record<string, unknown>), ...client.repo }
          : client.repo;
      const res = await client.octokit.request(route, params);
      return { status: res.status, data: res.data ?? null };
    } catch (err) {
      const e = err as { status?: number; response?: { data?: unknown } };
      if (typeof e.status !== "number" || e.status < 400) throw err;
      return { status: e.status, data: e.response?.data ?? null };
    }
  }

  /**
   * The agent token as one fixed secret (AI-565, ADR-0212): read the target's public key, seal
   * the value to it, PUT it. A 4xx comes back as `refused` (403: Secrets or Environments write
   * missing), a 404 on the environment as `no_environment`. Errors are rethrown with the status
   * and message only, never the request (which carries the sealed value).
   */
  async writeAgentToken(
    fullName: string,
    target: AgentTokenTarget,
    value: string,
  ): Promise<AgentTokenWrite | null> {
    AgentTokenTarget.parse(target);
    if (!value) throw new Error("empty token");
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const base =
      target === "repo"
        ? "/repos/{owner}/{repo}/actions/secrets"
        : "/repos/{owner}/{repo}/environments/{environment_name}/secrets";
    const params = target === "repo" ? client.repo : { ...client.repo, environment_name: target };
    let step = "public key";
    try {
      const res = await client.octokit.request(`GET ${base}/public-key`, params);
      const { key, key_id } = res.data as { key?: unknown; key_id?: unknown };
      if (typeof key !== "string" || typeof key_id !== "string" || !key_id) {
        throw new Error("the public key answer has no key");
      }
      const encrypted_value = await sealSecret(key, value);
      step = "write";
      await client.octokit.request(`PUT ${base}/{secret_name}`, {
        ...params,
        secret_name: AGENT_TOKEN_SECRET,
        encrypted_value,
        key_id,
      });
      return { result: "written" };
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        if (status === 404 && target !== "repo") return { result: "no_environment" };
        return { result: "refused", status };
      }
      const message = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
      // No `cause`: the caught error holds the request, sealed value included.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `agent token ${target} ${step} failed${typeof status === "number" ? ` (${status})` : ""}: ${message}`,
      );
    }
  }

  /**
   * AI-1274 (ADR-0611): deletes the repo-level token secret, the one fixed name. 404 answers
   * `absent`, another 4xx `refused` with its status; anything else is rethrown with its status.
   */
  async deleteAgentToken(fullName: string): Promise<AgentTokenDelete | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    try {
      await client.octokit.request("DELETE /repos/{owner}/{repo}/actions/secrets/{secret_name}", {
        ...client.repo,
        secret_name: AGENT_TOKEN_SECRET,
      });
      return { result: "deleted" };
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (status === 404) return { result: "absent" };
      if (typeof status === "number" && status >= 400 && status < 500) {
        return { result: "refused", status };
      }
      throw err;
    }
  }

  /**
   * Open high and critical dependency alerts (AI-498): one page (ADR-0028). A 403 is told apart
   * by its message: alerts turned off on the repo, else the App lacks the alerts read grant.
   */
  async listDependencyAlerts(fullName: string): Promise<DependencyAlertListing | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    try {
      const res = await client.octokit.request("GET /repos/{owner}/{repo}/dependabot/alerts", {
        ...client.repo,
        state: "open",
        severity: "high,critical",
        per_page: ALERTS_PER_PAGE,
      });
      const rows = (res.data as unknown[]).flatMap((a) => {
        const parsed = toDependencyAlert(a);
        return parsed ? [parsed] : [];
      });
      return {
        status: "ok",
        alerts: rows,
        complete: (res.data as unknown[]).length < ALERTS_PER_PAGE,
      };
    } catch (err) {
      const e = err as { status?: number; message?: string; response?: { data?: unknown } };
      if (e.status === 403 || e.status === 404) {
        const body = e.response?.data as { message?: unknown } | undefined;
        const text = `${typeof body?.message === "string" ? body.message : ""} ${e.message ?? ""}`;
        if (/disabled/i.test(text)) return { status: "alerts_off" };
        if (e.status === 403) return { status: "no_permission" };
        return null;
      }
      throw err;
    }
  }

  /**
   * Main's last image scan findings (AI-618): one artifacts page, then the newest default-branch
   * list's zip, downloaded only when its artifact changed (caps: ADR-0028, `IMAGE_SCAN_*`).
   */
  async listImageScanFindings(fullName: string): Promise<ImageScanListing | null> {
    const client = await this.repoClient(fullName);
    const repo = client && (await this.getRepo(fullName));
    if (!client || !repo) return null;
    try {
      // Other runs' artifacts of the same name (a fork PR's) could push main's off one page:
      // read on until a default-branch one shows, at most IMAGE_SCAN_PAGES pages.
      let picked: ReturnType<typeof pickImageScanArtifact> = null;
      for (let page = 1; page <= IMAGE_SCAN_PAGES && !picked; page++) {
        const res = await client.octokit.request("GET /repos/{owner}/{repo}/actions/artifacts", {
          ...client.repo,
          name: IMAGE_SCAN_ARTIFACT,
          per_page: 100,
          page,
        });
        const data = res.data as { artifacts?: unknown };
        const artifacts = Array.isArray(data.artifacts) ? (data.artifacts as unknown[]) : [];
        picked = pickImageScanArtifact(artifacts, repo.defaultBranch);
        if (artifacts.length < 100) break;
      }
      if (!picked || picked.size > IMAGE_SCAN_ZIP_MAX) return { status: "none" };
      const key = fullName.toLowerCase();
      const hit = this.imageScans.get(key);
      if (hit?.artifactId === picked.id) return structuredClone(hit.listing);
      const zip = await client.octokit.request(
        "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}",
        { ...client.repo, artifact_id: picked.id, archive_format: "zip" },
      );
      const bytes = new Uint8Array(zip.data as ArrayBuffer);
      const text =
        bytes.byteLength <= IMAGE_SCAN_ZIP_MAX
          ? readZipEntry(bytes, IMAGE_SCAN_FILE, IMAGE_SCAN_FILE_MAX)
          : null;
      const runUrl = `https://github.com/${repo.fullName}/actions/runs/${picked.runId}`;
      const listing: ImageScanListing =
        text === null ? { status: "none" } : toImageScanListing(text, runUrl, picked.createdAt);
      if (this.imageScans.size >= MAX_CACHE_ENTRIES) this.imageScans.clear();
      this.imageScans.set(key, { artifactId: picked.id, listing });
      return structuredClone(listing);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403) return { status: "no_permission" };
      if (status === 404 || status === 410) return { status: "none" };
      throw err;
    }
  }
}
