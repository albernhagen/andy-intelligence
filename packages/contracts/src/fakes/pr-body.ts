import type { Listing, OpenPullRequest, PullRequestDetails, Repo } from "../entities";

/** Returns the new description, or null to leave it. */
export type BodyEditor = (body: string) => string | null;

interface FakeHost {
  getRepo(fullName: string): Promise<Repo | null>;
  readonly pullRequests: Map<number, { details?: PullRequestDetails }>;
}

/** The in-memory `CodeHost.editPullRequestBody`: as GitHub's, without the size cap. */
export async function editFakeBody(
  host: FakeHost,
  fullName: string,
  number: number,
  edit: BodyEditor,
): Promise<"written" | "unchanged" | "missing" | "skipped"> {
  const repo = await host.getRepo(fullName);
  const pr = repo ? host.pullRequests.get(number) : undefined;
  if (!repo || !pr) return "missing";
  const details = pr.details ?? { body: "", mergedBy: null, mergedAt: null };
  const next = edit(details.body);
  if (next === null) return "skipped";
  if (next === details.body) return "unchanged";
  pr.details = { ...details, body: next };
  return "written";
}

const openPrs = new WeakMap<object, Map<string, Listing<OpenPullRequest>>>();

/** Test seam (AI-730): `listOpenPullRequestSummaries`'s answer per repo full name, per fake host. */
export function fakeOpenPrs(host: object): Map<string, Listing<OpenPullRequest>> {
  let prs = openPrs.get(host);
  if (!prs) openPrs.set(host, (prs = new Map()));
  return prs;
}

/** The in-memory `CodeHost.listOpenPullRequestSummaries`: what `fakeOpenPrs` holds for the repo. */
export async function listFakeOpenPrs(
  host: Pick<FakeHost, "getRepo">,
  fullName: string,
): Promise<Listing<OpenPullRequest> | null> {
  const repo = await host.getRepo(fullName);
  if (!repo) return null;
  const listing = fakeOpenPrs(host).get(repo.fullName) ?? { items: [], complete: true };
  return structuredClone(listing);
}

/**
 * The in-memory `CodeHost.retitlePullRequest` (AI-1310): sets the title of an App PR the
 * `fakeOpenPrs` listing holds (and of the stored PR, when there is one). False otherwise.
 */
export async function retitleFakePr(
  host: Pick<FakeHost, "getRepo"> & { readonly pullRequests: Map<number, object> },
  fullName: string,
  number: number,
  title: string,
): Promise<boolean> {
  const repo = await host.getRepo(fullName);
  const listed =
    repo &&
    fakeOpenPrs(host)
      .get(repo.fullName)
      ?.items.find((p) => p.number === number);
  if (!listed || listed.authorKind !== "app") return false;
  listed.title = title.slice(0, 256);
  const stored = host.pullRequests.get(number) as { pullRequest?: { title: string } } | undefined;
  if (stored?.pullRequest) stored.pullRequest.title = listed.title;
  return true;
}
