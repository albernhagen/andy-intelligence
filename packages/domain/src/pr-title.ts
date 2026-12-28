/**
 * PR titles start with their ticket key, `KEY-123: What it does` (AI-1309; the `release-note`
 * check in scripts/release-note-check.mjs fails a PR whose title doesn't). The pattern is the same
 * as that check's `TITLE_PATTERN`; `pr-title.test.ts` keeps the two equal.
 */
export const TITLE_KEY = /^[A-Z][A-Z0-9]{0,9}-\d+: \S/;

/** GitHub's cap on a PR title. */
export const MAX_PR_TITLE = 256;

/** A leading `KEY-123: ` (any project's key), stripped before another key goes on. */
const LEADING_KEY = /^[A-Z][A-Z0-9]{0,9}-\d+:\s*/;

/** Whether the title already starts with a ticket key. */
export const hasTitleKey = (title: string) => TITLE_KEY.test(title.trim());

/** `title` started with `key` (any key it started with replaced), within GitHub's cap. */
export function keyedTitle(key: string, title: string): string {
  const rest = title.trim().replace(LEADING_KEY, "") || "Update";
  return `${key}: ${rest}`.slice(0, MAX_PR_TITLE);
}
