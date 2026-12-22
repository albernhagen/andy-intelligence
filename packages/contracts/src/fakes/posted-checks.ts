import { CommitCheck, type HeadCheck, type Listing, type Repo } from "../entities";

/** AI-885: one check the fake code host's `postCheck` recorded. */
export type PostedCheck = { fullName: string; sha: string; check: CommitCheck };

/**
 * AI-885: the fake code host's head checks (a copy of `stored`, or none) with the checks `postCheck`
 * posted on that commit laid over them, oldest post first, so the newest of a name wins (as on the
 * host); only `names` when given.
 */
export function withPostedChecks(
  stored: Listing<HeadCheck> | undefined,
  posted: readonly PostedCheck[],
  sha: string,
  names?: readonly string[],
): Listing<HeadCheck> {
  const checks = structuredClone(stored ?? { items: [], complete: true });
  let items = checks.items;
  for (const { check: c } of posted.filter((p) => p.sha === sha)) {
    const item = { name: c.name, status: c.status, conclusion: c.conclusion, sourceId: null };
    items = [...items.filter((i) => i.name !== c.name), item];
  }
  return { ...checks, items: names ? items.filter((c) => names.includes(c.name)) : items };
}

/** AI-885: the fake `postCheck`: records the check when the repo is known. */
export function postFakeCheck(
  posted: PostedCheck[],
  repo: Repo | null,
  sha: string,
  check: CommitCheck,
): boolean {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("unexpected commit sha");
  const parsed = CommitCheck.parse(check);
  return !!repo && posted.push({ fullName: repo.fullName, sha, check: parsed }) > 0;
}
