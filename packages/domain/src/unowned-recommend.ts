import { NEEDS_YOU_NOTE_MAX } from "@andy/contracts";

/**
 * The one recommended action of a `pr_unowned` note (AI-993): the sentence the note ends with
 * and the primary button that does it. Every button opens the PR on GitHub (or its Checks or
 * Files tab), where Andy merges, closes, re-runs or fixes it; merging or closing the PR settles
 * the owner ticket, and a re-run or push is judged again by the next sweep. No agent task starts.
 *
 * Out of `unowned-prs.ts` so `needs-you-reason.ts` can read it without importing the sweep.
 */

export type UnownedRecommendation =
  "merge" | "review_merge" | "close" | "rebase" | "merge_main" | "rerun" | "fix";

/** The sentence after the recommendation: every `pr_unowned` note ends with it. */
export const UNOWNED_TAIL = "Merging or closing the PR closes this ticket.";

const RECOMMEND: Record<
  UnownedRecommendation,
  { sentence: string; label: (n: number) => string; tab: "" | "/checks" | "/files" }
> = {
  merge: { sentence: "merge it.", label: (n) => `Merge PR #${n}`, tab: "" },
  review_merge: {
    sentence: "review those files and merge it.",
    label: (n) => `Review and merge PR #${n}`,
    tab: "/files",
  },
  close: { sentence: "close it.", label: (n) => `Close PR #${n}`, tab: "" },
  rebase: {
    sentence: "ask the bot to rebase it (Dependabot: comment `@dependabot rebase` on the PR).",
    label: (n) => `Ask for a rebase on PR #${n}`,
    tab: "",
  },
  merge_main: {
    sentence: "merge main into its branch and push.",
    label: (n) => `Merge main into PR #${n}`,
    tab: "",
  },
  rerun: {
    sentence: "re-run them from the PR's Checks tab.",
    label: (n) => `Re-run checks on PR #${n}`,
    tab: "/checks",
  },
  fix: {
    sentence: "read the check's log on the PR and fix it.",
    label: (n) => `Fix PR #${n}`,
    tab: "/checks",
  },
};

const ORDER = Object.keys(RECOMMEND) as UnownedRecommendation[];

/** The note's last two sentences: the one recommendation, then the tail. */
const recommendLine = (r: UnownedRecommendation) =>
  `Recommended: ${RECOMMEND[r].sentence} ${UNOWNED_TAIL}`;

/**
 * A `pr_unowned` note: its reason, then its one recommendation. A long reason (many check or
 * file names) is cut, never the recommendation, so the stored note (`NEEDS_YOU_NOTE_MAX`) keeps it.
 */
export function unownedNote(reason: string, r: UnownedRecommendation): string {
  const line = recommendLine(r);
  const room = NEEDS_YOU_NOTE_MAX - line.length - 1;
  const cut = reason.length > room ? `${reason.slice(0, room - 1)}…` : reason;
  return `${cut} ${line}`;
}

/**
 * The recommendation a note ends with; null for a note written before AI-993. Read from the end
 * only, so a name earlier in the note can't pose as one.
 */
export function recommendationOf(note: string): UnownedRecommendation | null {
  return ORDER.find((r) => note.endsWith(recommendLine(r))) ?? null;
}

/** The primary button for a `pr_unowned` note on PR `pr`; an older note opens the PR. */
export function unownedAction(note: string, pr: { number: number; url: string }) {
  const r = recommendationOf(note);
  if (!r) return { kind: "link" as const, label: `Open PR #${pr.number}`, url: pr.url };
  const { label, tab } = RECOMMEND[r];
  return { kind: "link" as const, label: label(pr.number), url: `${pr.url}${tab}` };
}
