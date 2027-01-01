import type { ChangedPatch, Listing, PullRequest, PullRequestCommit, Repo } from "../entities";
import type { ReopenOutcome } from "../ports/code-host";

/** What the in-memory host knows for its close calls (`InMemoryCodeHost`'s own seams). */
interface FakeHost {
  getRepo(fullName: string): Promise<Repo | null>;
  listPullRequestCommits(fullName: string, n: number): Promise<Listing<PullRequestCommit>>;
  readonly pullRequests: Map<number, { pullRequest: PullRequest }>;
  readonly closedProposals: Set<number>;
  readonly closedWithComment: { fullName: string; number: number; comment: string }[];
  failClose: Error | null;
}

interface Seams {
  patches: Map<number, Listing<ChangedPatch>>;
  changesNothing: Map<number, boolean | null>;
}

const seams = new WeakMap<object, Seams>();

/**
 * Test seams (AI-991) per fake host: `patches` is `listChangedPatches`'s answer by PR number
 * (unset: none), `changesNothing` is `mergeChangesNothing`'s (unset: false, the PR changes
 * something).
 */
export function fakeSupersession(host: object): Seams {
  let s = seams.get(host);
  if (!s) seams.set(host, (s = { patches: new Map(), changesNothing: new Map() }));
  return s;
}

/** The in-memory `CodeHost.listChangedPatches`. */
export async function listFakePatches(
  host: FakeHost,
  fullName: string,
  number: number,
): Promise<Listing<ChangedPatch>> {
  if (!(await host.getRepo(fullName))) return { items: [], complete: true };
  const listing = fakeSupersession(host).patches.get(number);
  return structuredClone(listing ?? { items: [], complete: true });
}

/** The in-memory `CodeHost.mergeChangesNothing`: null for an unknown PR or a moved head. */
export async function fakeMergeChangesNothing(
  host: FakeHost,
  fullName: string,
  number: number,
  expectedHeadSha: string,
): Promise<boolean | null> {
  if (!(await host.getRepo(fullName))) return null;
  const pr = host.pullRequests.get(number)?.pullRequest;
  if (!pr || pr.state !== "open" || pr.headSha !== expectedHeadSha) return null;
  const answer = fakeSupersession(host).changesNothing.get(number);
  return answer === undefined ? false : answer;
}

/** The in-memory `CodeHost.closePullRequest` (AI-991): refuses as the host does. */
export async function closeFakePullRequest(
  host: FakeHost,
  fullName: string,
  number: number,
  expectedHeadSha: string,
  comment: string,
): Promise<boolean> {
  const repo = await host.getRepo(fullName);
  if (!repo) return false;
  if (host.failClose) throw host.failClose;
  const stored = host.pullRequests.get(number);
  const pr = stored?.pullRequest;
  if (!stored || !pr || pr.state !== "open" || pr.fromFork) return false;
  if (pr.headSha !== expectedHeadSha) return false;
  stored.pullRequest = { ...pr, state: "closed" };
  host.closedWithComment.push({ fullName: repo.fullName, number, comment });
  return true;
}

const cleanMerges = new WeakMap<object, Set<string>>();

/** Test seam (AI-1571): the commits that are clean merges of the default branch, by sha. */
export function fakeCleanMerges(host: object): Set<string> {
  let s = cleanMerges.get(host);
  if (!s) cleanMerges.set(host, (s = new Set()));
  return s;
}

/** The in-memory `CodeHost.appOnlyHead`: `appLogin`'s commits and `fakeCleanMerges` only. */
export async function fakeAppOnlyHead(
  host: Pick<FakeHost, "getRepo" | "listPullRequestCommits">,
  appLogin: string,
  fullName: string,
  n: number,
): Promise<string | null> {
  if (!(await host.getRepo(fullName))) return null;
  const { items, complete } = await host.listPullRequestCommits(fullName, n);
  const clean = fakeCleanMerges(host);
  if (!complete || items.some((c) => c.author !== appLogin && !clean.has(c.sha))) return null;
  return items.at(-1)?.sha ?? null;
}

/** The in-memory `CodeHost.closeProposal` (AI-633): only a PR whose `appOnlyHead` is `head`. */
export async function closeFakeProposal(
  host: FakeHost,
  appLogin: string,
  fullName: string,
  n: number,
  head: string,
  comment: string,
): Promise<boolean> {
  const repo = await host.getRepo(fullName);
  if (!repo) return false;
  if (host.failClose) throw host.failClose;
  if ((await fakeAppOnlyHead(host, appLogin, fullName, n)) !== head) return false;
  if (host.closedProposals.has(n)) return false;
  host.closedProposals.add(n);
  host.closedWithComment.push({ fullName: repo.fullName, number: n, comment });
  return true;
}

/** AI-881: `setPullRequestDraft`: flips the stored PR's `draft`; only an open PR of a known repo. */
export async function setFakeDraft(
  host: Pick<FakeHost, "getRepo" | "pullRequests">,
  fullName: string,
  number: number,
  draft: boolean,
): Promise<"written" | "unchanged" | "missing"> {
  const pr = (await host.getRepo(fullName)) ? host.pullRequests.get(number) : undefined;
  if (pr?.pullRequest.state !== "open") return "missing";
  if (pr.pullRequest.draft === draft) return "unchanged";
  pr.pullRequest.draft = draft;
  return "written";
}

/** The fake's `getPullRequest`: a copy, with its conflict state from the test seams. */
export async function getFakePr(
  host: Pick<FakeHost, "getRepo" | "pullRequests"> & {
    conflictsUnknown: Set<string>;
    conflictsWithDefault: Set<string>;
  },
  fullName: string,
  number: number,
): Promise<PullRequest | null> {
  const pr = (await host.getRepo(fullName)) ? host.pullRequests.get(number) : undefined;
  if (!pr) return null;
  const out = structuredClone(pr.pullRequest);
  if (host.conflictsUnknown.has(out.headSha)) return { ...out, conflicts: null };
  return { ...out, conflicts: host.conflictsWithDefault.has(out.headSha) };
}

/** A revert `revertPullRequest` opened (AI-947). */
export interface FakeRevert {
  fullName: string;
  number: number;
  title: string;
  body: string;
}

const reverts = new WeakMap<object, FakeRevert[]>();

/** Test seam (AI-947): the reverts a fake host opened, in order. */
export function fakeReverts(host: object): FakeRevert[] {
  let list = reverts.get(host);
  if (!list) reverts.set(host, (list = []));
  return list;
}

/** The fake `revertPullRequest`: a new PR numbered from 4000; null when the repo isn't known. */
export async function revertFakePr(
  host: Pick<FakeHost, "getRepo">,
  fullName: string,
  number: number,
  text: { title: string; body: string },
): Promise<{ number: number; url: string; branch: string } | null> {
  const repo = await host.getRepo(fullName);
  if (!repo) return null;
  const n = 4000 + fakeReverts(host).push({ fullName: repo.fullName, number, ...text });
  return { number: n, url: `${repo.url}/pull/${n}`, branch: `revert-${number}` };
}

/** Test seams for `reopenPullRequest` (AI-1413) per fake host. */
interface ReopenSeams {
  /** PR numbers whose head branch is gone, so a reopen is refused. */
  branchGone: Set<number>;
  /** Reopens, in order. */
  reopened: { fullName: string; number: number; comment: string }[];
}

const reopenSeams = new WeakMap<object, ReopenSeams>();

/** Test seams (AI-1413): `branchGone` refuses a reopen; `reopened` lists the reopens. */
export function fakeReopen(host: object): ReopenSeams {
  let s = reopenSeams.get(host);
  if (!s) reopenSeams.set(host, (s = { branchGone: new Set(), reopened: [] }));
  return s;
}

/** The in-memory `CodeHost.reopenPullRequest` (AI-1413): answers as the host does. */
export async function reopenFakePullRequest(
  host: Pick<FakeHost, "getRepo" | "pullRequests">,
  fullName: string,
  number: number,
  comment: string,
): Promise<ReopenOutcome> {
  const repo = await host.getRepo(fullName);
  const stored = repo ? host.pullRequests.get(number) : undefined;
  if (!repo || !stored) return "missing";
  const pr = stored.pullRequest;
  if (pr.state !== "closed") return pr.state;
  const seams = fakeReopen(host);
  if (seams.branchGone.has(number)) return "branch_missing";
  stored.pullRequest = { ...pr, state: "open", closedAt: null };
  seams.reopened.push({ fullName: repo.fullName, number, comment });
  return "reopened";
}
