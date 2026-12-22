import type { CommitCheck, HeadCheck, Listing } from "../entities";

/**
 * AI-885: the fake code host's head checks with the checks `postCheck` posted on that commit laid
 * over them, oldest post first, so the newest of a name wins (as on the host).
 */
export function withPostedChecks(
  checks: Listing<HeadCheck>,
  posted: readonly { sha: string; check: CommitCheck }[],
  sha: string,
): Listing<HeadCheck> {
  let items = checks.items;
  for (const { check: c } of posted.filter((p) => p.sha === sha)) {
    const item = { name: c.name, status: c.status, conclusion: c.conclusion, sourceId: null };
    items = [...items.filter((i) => i.name !== c.name), item];
  }
  return { ...checks, items };
}
