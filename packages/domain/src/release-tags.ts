import { RELEASE_TAG_PATTERN, type CodeHost, type CodeHostEvent } from "@andy/contracts";
import { BASELINE_CLI } from "./onboarding";

/**
 * Release tags on merge (AI-416, ADR-0168). The baseline CLI runs from a tag of the source repo
 * (`npx -y github:<owner>/<repo>#vX.Y.Z`, R-AI-409). When a PR merges into the source repo's
 * default branch and the tag that `platform/baseline/files.mjs` pins at the merge commit doesn't
 * exist yet, the App creates it there, so nobody tags by hand. A tag that exists never moves.
 */

/** The file whose `BASELINE_CLI` names the tag; read at the merge commit, never the PR head. */
export const CLI_PIN_FILE = "platform/baseline/files.mjs";

const CLI_LINE =
  /^export const BASELINE_CLI = "npx -y github:([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#(v[0-9.]+)";$/m;

/** The repo and tag a `BASELINE_CLI` line pins; null when the text has no well-formed one. */
export function cliPin(text: string): { repo: string; tag: string } | null {
  const m = CLI_LINE.exec(text);
  if (!m || !RELEASE_TAG_PATTERN.test(m[2]!)) return null;
  return { repo: m[1]!, tag: m[2]! };
}

/** The baseline source repo, from this build's own pin (the repo the CLI runs from). */
export const SOURCE_REPO = cliPin(`export const BASELINE_CLI = "${BASELINE_CLI}";`)!.repo;

/**
 * `off-main`: the tag was already there, on a commit the default branch doesn't contain (or one
 * the host can't name). Only an admin or the App creates tags, so that means someone made it
 * outside this flow: the caller logs it as an error for Andy (R-AI-416).
 */
export type ReleaseTagOutcome =
  | { result: "skipped"; reason: "not-a-merge" | "not-source" | "no-pin" | "pin-elsewhere" }
  | { result: "created" | "exists" | "off-main"; tag: string; sha: string | null };

/**
 * Tags the source repo's merge commit when its CLI pin names a missing tag. Only a PR merged into
 * the default branch with a merge commit counts. Throws when the host refuses (logged by the
 * caller; the next merge tries again while the tag is missing).
 */
export async function tagReleaseOnMerge(
  host: Pick<CodeHost, "readFile" | "createReleaseTag" | "headContains">,
  record: CodeHostEvent,
  source: string = SOURCE_REPO,
): Promise<ReleaseTagOutcome> {
  if (
    record.kind !== "pull_request" ||
    record.action !== "closed" ||
    record.pullRequest.state !== "merged" ||
    !record.pullRequest.intoDefaultBranch ||
    !record.pullRequest.mergeSha
  ) {
    return { result: "skipped", reason: "not-a-merge" };
  }
  if (record.repo.toLowerCase() !== source.toLowerCase()) {
    return { result: "skipped", reason: "not-source" };
  }
  const sha = record.pullRequest.mergeSha;
  const text = await host.readFile(record.repo, CLI_PIN_FILE, sha);
  const pin = text === null ? null : cliPin(text);
  if (!pin) return { result: "skipped", reason: "no-pin" };
  if (pin.repo.toLowerCase() !== source.toLowerCase()) {
    return { result: "skipped", reason: "pin-elsewhere" };
  }
  const made = await host.createReleaseTag(record.repo, pin.tag, sha);
  if (made.result === "created") return { result: "created", tag: pin.tag, sha };
  // An existing tag is fine only on a commit the merge commit (so main) already contains.
  const onMain = made.sha !== null && (await host.headContains(record.repo, sha, made.sha));
  return { result: onMain ? "exists" : "off-main", tag: pin.tag, sha: made.sha };
}
