import type {
  AgentTokenTarget,
  CodeHost,
  CodeHostConnection,
  CodeHostConnectionStore,
  CommitCheck,
  BaselineProposal,
  PackagesProposal,
  DocsCommit,
  FileProposal,
  ProposedPullRequest,
  RepoSettingMethod,
  ReviewOverrideLabel,
} from "@andy/contracts";
import { BASELINE_SOURCE_REPO, type AppPrTickets, type AppProposal } from "@andy/domain";
import { GitHubCodeHost } from "@andy/github";
import { countGitHubCall, gitHubLimit } from "./call-meter";
import { commitDocsChecked, prepareBaselineProposal, proposeFileChecked } from "./pre-pr";

/** How long a read connection is reused; Secret Manager is read at most this often. */
export const CONNECTION_CACHE_MS = 5 * 60_000;
/** "Not connected" is re-checked sooner, so another instance's new connection shows up fast. */
export const NOT_CONNECTED_CACHE_MS = 10_000;

export type CodeHostFactory = (connection: CodeHostConnection) => CodeHost;

export const gitHubCodeHost: CodeHostFactory = (c) =>
  new GitHubCodeHost(
    { appId: c.appId, slug: c.slug, privateKey: c.privateKey },
    undefined,
    Date.now,
    // AI-917: one limit state per server, and every call counted per caller.
    { limit: gitHubLimit, onCall: countGitHubCall, settingsWriteRefused: BASELINE_SOURCE_REPO },
  );

/**
 * The GitHub App connection (ADR-0043), read from the store and cached per instance, so a
 * webhook burst doesn't read Secret Manager per delivery. `invalidate()` after a save.
 */
export class GitHubConnection {
  private cached: { value: CodeHostConnection | null; at: number } | null = null;
  private host: { appId: string; host: CodeHost } | null = null;
  /** AI-1310: files a ticket for each PR the App opens; wired at startup (`fileAppPrTicketsWith`). */
  private appPrTickets: Pick<AppPrTickets, "open"> | null = null;

  constructor(
    readonly store: CodeHostConnectionStore,
    private readonly makeHost: CodeHostFactory = gitHubCodeHost,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<CodeHostConnection | null> {
    const ttl = this.cached?.value ? CONNECTION_CACHE_MS : NOT_CONNECTED_CACHE_MS;
    if (!this.cached || this.now() - this.cached.at >= ttl) {
      this.cached = { value: await this.store.get(), at: this.now() };
    }
    return this.cached.value;
  }

  invalidate(): void {
    this.cached = null;
  }

  /** Wires the App PR tickets in, once at startup; returns this connection. */
  fileAppPrTicketsWith(tickets: Pick<AppPrTickets, "open">): this {
    this.appPrTickets = tickets;
    return this;
  }

  /** Opens an App PR through `open`, with its ticket's key first in the title once wired. */
  openAppPr<P extends AppProposal>(
    repo: string,
    proposal: P,
    open: (p: P) => Promise<ProposedPullRequest | null>,
  ): Promise<ProposedPullRequest | null> {
    return this.appPrTickets ? this.appPrTickets.open(repo, proposal, open) : open(proposal);
  }

  /** A CodeHost for the current App, or null when GitHub isn't connected. */
  async codeHost(): Promise<CodeHost | null> {
    const connection = await this.get();
    if (!connection) return null;
    if (this.host?.appId !== connection.appId) {
      this.host = { appId: connection.appId, host: this.makeHost(connection) };
    }
    return this.host.host;
  }
}

const EMPTY_LISTING = { items: [], complete: true };

/** CodeHost that follows the connection; before GitHub is connected it knows no repos. */
export class ConnectedCodeHost implements CodeHost {
  constructor(private readonly connection: GitHubConnection) {}

  async getRepo(fullName: string) {
    return (await this.connection.codeHost())?.getRepo(fullName) ?? null;
  }

  async listInstalledRepos() {
    return (await this.connection.codeHost())?.listInstalledRepos() ?? [];
  }

  async issueRepoToken(fullName: string, options?: { workflows?: boolean }) {
    return (await this.connection.codeHost())?.issueRepoToken(fullName, options) ?? null;
  }

  async dispatchWorkflow(fullName: string, workflow: string, inputs: Record<string, string>) {
    return (await this.connection.codeHost())?.dispatchWorkflow(fullName, workflow, inputs) ?? null;
  }

  async getWorkflowRun(fullName: string, runId: string) {
    return (await this.connection.codeHost())?.getWorkflowRun(fullName, runId) ?? null;
  }

  async hasWorkflowRun(fullName: string, workflow: string, sha: string) {
    return (await this.connection.codeHost())?.hasWorkflowRun(fullName, workflow, sha) ?? null;
  }

  async answerRunGate(
    fullName: string,
    runId: string,
    environment: string,
    approved: boolean,
    comment: string,
  ) {
    const host = await this.connection.codeHost();
    return (await host?.answerRunGate(fullName, runId, environment, approved, comment)) ?? false;
  }

  async listWaitingRuns(fullName: string, max: number) {
    return (await this.connection.codeHost())?.listWaitingRuns(fullName, max) ?? null;
  }

  async listRunGateEnvironments(fullName: string, runId: string) {
    return (await this.connection.codeHost())?.listRunGateEnvironments(fullName, runId) ?? null;
  }

  async listRunApprovals(fullName: string, runId: string) {
    return (await this.connection.codeHost())?.listRunApprovals(fullName, runId) ?? null;
  }

  async cancelWorkflowRun(fullName: string, runId: string) {
    await (await this.connection.codeHost())?.cancelWorkflowRun(fullName, runId);
  }

  async getPullRequest(fullName: string, number: number) {
    return (await this.connection.codeHost())?.getPullRequest(fullName, number) ?? null;
  }

  async getPullRequestDetails(fullName: string, number: number) {
    return (await this.connection.codeHost())?.getPullRequestDetails(fullName, number) ?? null;
  }

  async editPullRequestBody(
    fullName: string,
    number: number,
    edit: (body: string) => string | null,
  ) {
    return (
      (await (await this.connection.codeHost())?.editPullRequestBody(fullName, number, edit)) ??
      "missing"
    );
  }

  async retitlePullRequest(fullName: string, number: number, title: string) {
    const host = await this.connection.codeHost();
    return (await host?.retitlePullRequest?.(fullName, number, title)) ?? false;
  }

  async setPullRequestDraft(fullName: string, number: number, draft: boolean) {
    const host = await this.connection.codeHost();
    return (await host?.setPullRequestDraft?.(fullName, number, draft)) ?? "missing";
  }

  async listChangedFiles(fullName: string, number: number) {
    return (await this.connection.codeHost())?.listChangedFiles(fullName, number) ?? EMPTY_LISTING;
  }

  async listChangedPatches(fullName: string, number: number) {
    return (
      (await this.connection.codeHost())?.listChangedPatches(fullName, number) ?? EMPTY_LISTING
    );
  }

  async mergeChangesNothing(fullName: string, number: number, expectedHeadSha: string) {
    const host = await this.connection.codeHost();
    return host ? host.mergeChangesNothing(fullName, number, expectedHeadSha) : null;
  }

  async listHeadChecks(fullName: string, sha: string, names?: readonly string[]) {
    return (
      (await this.connection.codeHost())?.listHeadChecks(fullName, sha, names) ?? EMPTY_LISTING
    );
  }

  async checkAnnotations(fullName: string, checkId: number) {
    return (await this.connection.codeHost())?.checkAnnotations(fullName, checkId) ?? null;
  }

  async listRunJobs(fullName: string, runId: string) {
    return (await this.connection.codeHost())?.listRunJobs(fullName, runId) ?? null;
  }

  async workflowRunLog(fullName: string, runId: string, maxChars: number, job?: string) {
    const host = await this.connection.codeHost();
    return host?.workflowRunLog(fullName, runId, maxChars, job) ?? null;
  }

  async checkLog(fullName: string, checkId: number, maxChars: number) {
    return (await this.connection.codeHost())?.checkLog(fullName, checkId, maxChars) ?? null;
  }

  async reviewComment(fullName: string, number: number, marker: string, maxChars: number) {
    return (
      (await this.connection.codeHost())?.reviewComment(fullName, number, marker, maxChars) ?? null
    );
  }

  async putAppComment(fullName: string, number: number, marker: string, body: string) {
    const host = await this.connection.codeHost();
    return (await host?.putAppComment(fullName, number, marker, body)) ?? false;
  }

  async rerunCheck(fullName: string, checkId: number) {
    return (await this.connection.codeHost())?.rerunCheck(fullName, checkId) ?? false;
  }

  async postCheck(fullName: string, sha: string, check: CommitCheck) {
    return (await this.connection.codeHost())?.postCheck(fullName, sha, check) ?? false;
  }

  async markReviewDeferred(fullName: string, number: number, comment: string) {
    return (
      (await this.connection.codeHost())?.markReviewDeferred(fullName, number, comment) ?? false
    );
  }

  async removeReviewLabels(
    fullName: string,
    number: number,
    labels: readonly ReviewOverrideLabel[],
  ) {
    const host = await this.connection.codeHost();
    return host?.removeReviewLabels(fullName, number, labels) ?? false;
  }

  async listRequiredChecks(fullName: string, branch: string) {
    return (await this.connection.codeHost())?.listRequiredChecks(fullName, branch) ?? [];
  }

  async listPullRequestCommits(fullName: string, number: number) {
    return (
      (await this.connection.codeHost())?.listPullRequestCommits(fullName, number) ?? EMPTY_LISTING
    );
  }

  async readFile(fullName: string, path: string, ref: string) {
    return (await this.connection.codeHost())?.readFile(fullName, path, ref) ?? null;
  }

  async listFiles(fullName: string, dir: string, ref: string) {
    return (await this.connection.codeHost())?.listFiles(fullName, dir, ref) ?? null;
  }

  async listTree(fullName: string, ref: string) {
    return (await this.connection.codeHost())?.listTree(fullName, ref) ?? null;
  }

  async mergePullRequest(fullName: string, number: number, expectedHeadSha: string) {
    const host = await this.connection.codeHost();
    if (!host) throw new Error("GitHub is not connected");
    return host.mergePullRequest(fullName, number, expectedHeadSha);
  }

  async headContains(fullName: string, head: string, base: string) {
    return (await this.connection.codeHost())?.headContains(fullName, head, base) ?? null;
  }

  async updateBranch(fullName: string, number: number, expectedHeadSha: string) {
    const host = await this.connection.codeHost();
    if (!host) throw new Error("GitHub is not connected");
    return host.updateBranch(fullName, number, expectedHeadSha);
  }

  async diffDigest(fullName: string, number: number) {
    return (await this.connection.codeHost())?.diffDigest(fullName, number) ?? null;
  }

  async listCommitsBetween(fullName: string, base: string, head: string) {
    return (await this.connection.codeHost())?.listCommitsBetween(fullName, base, head) ?? null;
  }

  /**
   * Formats the proposal's Markdown and adds its release note first (AI-529, pre-pr.ts); then
   * opens it with its ticket's key first in the title (AI-1310, `GitHubConnection.openAppPr`).
   */
  async proposeFile(fullName: string, proposal: FileProposal) {
    const host = await this.connection.codeHost();
    if (!host) return null;
    return proposeFileChecked(host, fullName, proposal, (p) =>
      this.connection.openAppPr(fullName, p, (q) => host.proposeFile(fullName, q)),
    );
  }

  /** Formats the Markdown files as a proposal's are (pre-pr.ts). */
  async commitDocs(fullName: string, commit: DocsCommit) {
    const host = await this.connection.codeHost();
    return host ? commitDocsChecked(host, fullName, commit) : false;
  }

  async listOpenPullRequests(fullName: string, headPrefix: string) {
    return (await this.connection.codeHost())?.listOpenPullRequests(fullName, headPrefix) ?? null;
  }

  async listOpenPullRequestSummaries(fullName: string) {
    return (await this.connection.codeHost())?.listOpenPullRequestSummaries(fullName) ?? null;
  }

  async revertPullRequest(fullName: string, number: number, text: { title: string; body: string }) {
    return (await this.connection.codeHost())?.revertPullRequest(fullName, number, text) ?? null;
  }

  async appOnlyHead(fullName: string, number: number) {
    return (await this.connection.codeHost())?.appOnlyHead(fullName, number) ?? null;
  }

  async closeProposal(fullName: string, number: number, expectedHeadSha: string, comment: string) {
    const host = await this.connection.codeHost();
    return host ? host.closeProposal(fullName, number, expectedHeadSha, comment) : false;
  }

  async closePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ) {
    const host = await this.connection.codeHost();
    return host ? host.closePullRequest(fullName, number, expectedHeadSha, comment) : false;
  }

  async reopenPullRequest(fullName: string, number: number, comment: string) {
    const host = await this.connection.codeHost();
    return host ? host.reopenPullRequest(fullName, number, comment) : ("missing" as const);
  }

  /**
   * Adds a release note to the description when it has none (AI-529, pre-pr.ts); then opens it
   * with its ticket's key first in the title (AI-1310).
   */
  async proposeFiles(fullName: string, proposal: BaselineProposal) {
    const host = await this.connection.codeHost();
    if (!host) return null;
    return this.connection.openAppPr(fullName, prepareBaselineProposal(proposal), (q) =>
      host.proposeFiles(fullName, q),
    );
  }

  /** AI-1435: opened with its own ticket's key first in the title, like every PR of the App's. */
  async proposePackages(fullName: string, proposal: PackagesProposal) {
    const host = await this.connection.codeHost();
    if (!host) return null;
    return this.connection.openAppPr(fullName, proposal, (q) => host.proposePackages(fullName, q));
  }

  async listDependencyAlerts(fullName: string) {
    return (await this.connection.codeHost())?.listDependencyAlerts(fullName) ?? null;
  }

  async listImageScanFindings(fullName: string) {
    return (await this.connection.codeHost())?.listImageScanFindings(fullName) ?? null;
  }

  async appAccess(fullName: string) {
    return (await this.connection.codeHost())?.appAccess(fullName) ?? null;
  }

  async readRepoSetting(fullName: string, subpath: string) {
    return (await this.connection.codeHost())?.readRepoSetting(fullName, subpath) ?? null;
  }

  async writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ) {
    const host = await this.connection.codeHost();
    return host ? host.writeRepoSetting(fullName, method, subpath, body) : null;
  }

  async writeAgentToken(fullName: string, target: AgentTokenTarget, value: string) {
    const host = await this.connection.codeHost();
    return host ? host.writeAgentToken(fullName, target, value) : null;
  }

  async deleteAgentToken(fullName: string) {
    return (await this.connection.codeHost())?.deleteAgentToken(fullName) ?? null;
  }

  async branchSha(fullName: string, branch: string) {
    return (await this.connection.codeHost())?.branchSha(fullName, branch) ?? null;
  }

  async createReleaseTag(fullName: string, tag: string, sha: string) {
    const host = await this.connection.codeHost();
    if (!host) throw new Error("GitHub is not connected");
    return host.createReleaseTag(fullName, tag, sha);
  }
}
