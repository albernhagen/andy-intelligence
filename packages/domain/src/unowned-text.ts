import { PACKAGES_BRANCH_PREFIX, type OpenPullRequest } from "@andy/contracts";
import { RULES_BRANCH_PREFIX } from "./config-proposals-pr";
import { safeChecks } from "./main-fixes";
import { isPlatformUpdatePr } from "./platform-update-prs";
import type { UnownedKind } from "./unowned-kind";

/**
 * Plain words the unowned PR sweep (`unowned-prs.ts`) writes, and which red PR gets a fix; out of
 * that file for its size.
 */

/** Plain author logins and branch names only reach a ticket. */
const SAFE_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

const who: Record<UnownedKind, string> = {
  bot: "a bot",
  app: "the Andy Intelligence App",
  session: "a Claude session", // SESSION_OPENER
};

const safeLogin = (login: string) => (SAFE_LOGIN.test(login) ? login : "a bot");
/** Who opened the PR, in plain words: a bot's plain login, else its kind. */
export const openedBy = (pr: OpenPullRequest, kind: UnownedKind) =>
  kind === "bot" ? safeLogin(pr.author) : who[kind];
export const safeBranch = (branch: string) =>
  SAFE_BRANCH.test(branch) && !branch.includes("..") ? `\`${branch}\`` : "its branch";

/**
 * Whether a red PR of this kind gets a fix ticket: every kind but the App's config proposal PR,
 * which closes when red for a day (AI-1042), its packages PR, whose lockfile no agent may edit
 * (AI-1435), and its platform update PR, whose fix belongs in the platform's project (AI-1323,
 * `platform-update-prs.ts`).
 */
export const getsFix = (pr: Pick<OpenPullRequest, "headRef" | "authorKind">, kind: UnownedKind) =>
  !(
    kind === "app" &&
    (pr.headRef.startsWith(RULES_BRANCH_PREFIX) ||
      pr.headRef.startsWith(PACKAGES_BRANCH_PREFIX) ||
      isPlatformUpdatePr(pr))
  );

/** The comment on a config proposal PR the sweep closes: plain check names only. */
export function rulesCloseComment(failed: readonly string[]): string {
  const names = safeChecks(failed)
    .map((n) => `\`${n}\``)
    .join(", ");
  return `Closed by andy-intelligence: its required check(s) ${names} failed over a day ago and no ticket owns this PR (AI-1042). The config proposal behind it stays accepted. If its problem comes back, the sweep proposes the rule again, and accepting it opens a new PR from the latest main.`;
}
