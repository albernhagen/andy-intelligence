import type { CodeHost } from "@andy/contracts";
import { baselineBranch } from "@andy/domain";
import { RECORD_PATH } from "../../../../platform/baseline/plan.mjs";
import { parseRecord } from "./baseline-drift";
import { BASELINE_REF, BASELINE_SOURCE } from "./registration";

/**
 * AI-1409: what a queued settings try needs to run an open update PR's retired-check step again
 * (`SettingsRollout.retryUpdateOpened`): the version the PR branch's `.andy/baseline.json` records
 * (`sha`) and the one its default branch records (`recorded`). The branch is the repo's text, so
 * `sha` must be a full sha that starts with the branch's sha7 and is a commit on the source's main
 * (as `applyRecord`). Null when it isn't an update branch or the version doesn't pass. Throws when
 * a read fails (the caller retries a rate-limited one).
 */
export async function openUpdateVersions(
  codeHost: Pick<CodeHost, "readFile" | "listCommitsBetween">,
  repo: string,
  defaultBranch: string,
  branch: string,
): Promise<{ sha: string; recorded: string | null } | null> {
  const parsed = baselineBranch(branch);
  if (parsed?.kind !== "update") return null;
  const [opened, current] = await Promise.all([
    codeHost.readFile(repo, RECORD_PATH, branch),
    codeHost.readFile(repo, RECORD_PATH, defaultBranch),
  ]);
  const sha = parseRecord(opened)?.version ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(parsed.sha7)) return null;
  const range = await codeHost.listCommitsBetween(BASELINE_SOURCE, sha, BASELINE_REF);
  if (range?.status !== "ahead" && range?.status !== "identical") return null;
  return { sha, recorded: parseRecord(current)?.version ?? null };
}
