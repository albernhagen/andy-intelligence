/**
 * The release-note block on every PR the App opens outside builds (AI-529, ADR-0121): brief,
 * architecture, spec drafts and baseline PRs. A managed repo's `release-note` check (a baseline
 * workflow) fails a PR without one, so the App always writes it first in the description.
 */
import { parseReleaseNote, RELEASE_NOTE_CAPS, releaseNoteWords } from "./release-note";

export interface AppPrNote {
  whatChanged: string;
  howItWorks: string;
  needsYou?: string;
}

/**
 * `body` with the release-note block first. Throws when a field is empty or over its word cap
 * (a bug in the caller's fixed text: its tests catch it before it ships).
 */
export function withReleaseNote(note: AppPrNote, body: string): string {
  const lines = [
    `What changed: ${oneLine(note.whatChanged)}`,
    `How it works: ${oneLine(note.howItWorks)}`,
  ];
  if (note.needsYou) lines.push(`Needs you: ${oneLine(note.needsYou)}`);
  const block = lines.join("\n");
  const { problems } = parseReleaseNote(block);
  if (problems.length > 0) throw new Error(`release note: ${problems.join(" ")}`);
  return `${block}\n\n${body}`;
}

/**
 * The description with a release note: unchanged when it already passes the check, else with a
 * generic block from the PR title first (the last guard before the App opens a PR, AI-529).
 */
export function ensureReleaseNote(title: string, body: string): string {
  if (parseReleaseNote(body).problems.length === 0) return body;
  const subject = capWords(oneLine(title) || "Changes", RELEASE_NOTE_CAPS.whatChanged - 6);
  return withReleaseNote(
    {
      whatChanged: `The Andy Intelligence App proposes: ${subject}`,
      howItWorks:
        "The App wrote these files from its own templates and opened this PR; the description below lists what changed and why.",
    },
    body,
  );
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function capWords(text: string, max: number): string {
  if (releaseNoteWords(text) <= max) return `${text.replace(/[.!?]+$/, "")}.`;
  return `${text.split(" ").slice(0, max).join(" ")}…`;
}
