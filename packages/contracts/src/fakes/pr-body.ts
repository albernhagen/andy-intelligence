import type { PullRequestDetails, Repo } from "../entities";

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
