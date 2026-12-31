import type { OpenPullRequest } from "@andy/contracts";
import { safeChecks } from "./main-fixes";
import { addsPackageScript, isPackagesBranch } from "./packages-prs";
import type { UnownedKind } from "./unowned-kind";
import type { ChecksState } from "./unowned-pr-checks";
import { unownedNote, type UnownedRecommendation } from "./unowned-recommend";
import { openedBy } from "./unowned-text";

/** What Needs-you says about a PR the unowned PR sweep can't settle; apart for its size. */

/** A packages PR (AI-1435): the App's own, whose merge a stopped build waits on. */
export const isWaitedOn = (u: { pr: OpenPullRequest; kind: UnownedKind }) =>
  u.kind === "app" && isPackagesBranch(u.pr.headRef);

/**
 * AI-1455: a packages PR only Andy merges, since it adds a script, whose required checks passed: a
 * build waits on him, so he is asked at once.
 */
export const isScriptMerge = (u: { pr: OpenPullRequest; kind: UnownedKind }, checks: ChecksState) =>
  isWaitedOn(u) &&
  addsPackageScript(u.pr.headRef) &&
  checks.failed.length === 0 &&
  checks.waiting.length === 0;

/**
 * The Needs-you note: what the PR waits on and the step that settles it. Plain text; names only
 * pass `safeChecks`, the login `SAFE_LOGIN`.
 */
export function waitingNote(
  repo: string,
  pr: OpenPullRequest,
  kind: UnownedKind,
  detail: { conflicts: boolean | null; checks: ChecksState; fixClosed: boolean },
): string {
  const by = openedBy(pr, kind);
  const packages = isWaitedOn({ pr, kind });
  const head = packages
    ? `PR #${pr.number} in ${repo} adds packages a build needs, and the build waits for it.`
    : `PR #${pr.number} in ${repo}, opened by ${by}, has been open over a day and no ticket owns it.`;
  const names = (list: string[]) => safeChecks(list).join(", ");
  // AI-993: the reason, then exactly one recommended action (`unowned-recommend.ts`).
  const [why, next] = ((): [string, UnownedRecommendation] => {
    const { conflicts, checks, fixClosed } = detail;
    if (conflicts && kind === "bot")
      return ["It conflicts with main and a bot's branch gets no update from main.", "rebase"];
    if (conflicts && kind === "session")
      return ["It conflicts with main and no update from main resolved it.", "merge_main"];
    if (conflicts)
      return ["It conflicts with main; the App opens a fresh one from the latest main.", "close"];
    const red = `Its required check(s) ${names(checks.failed)} failed.`;
    if (checks.failed.length && fixClosed)
      return [`${red} Its fix ticket closed, so the fix replaced it or can't work.`, "close"];
    if (checks.failed.length && packages)
      return [
        `${red} The packages can't go in as they are; closing it hands the build back.`,
        "close",
      ];
    if (checks.failed.length && kind === "app")
      return [`${red} The App writes it from the platform: a fix belongs in project AI.`, "close"];
    if (checks.failed.length) return [`${red} No fix task is due for it.`, "fix"];
    if (checks.waiting.length)
      return [
        `Its required check(s) ${names(checks.waiting)} haven't passed (cancelled, never run, or still running).`,
        "rerun",
      ];
    if (isScriptMerge({ pr, kind }, checks))
      return [
        "Its required checks pass. It also adds a script to package.json, a command CI may run, so only you merge it.",
        "review_merge",
      ];
    return ["Its required checks pass and it waits for a review or a merge.", "merge"];
  })();
  return unownedNote(`Needs you: ${head} ${why}`, next);
}
