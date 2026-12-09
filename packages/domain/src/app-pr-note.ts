/**
 * The description of every PR the App opens outside builds (AI-529, AI-666): brief,
 * architecture, spec drafts, AGENTS.md proposals, baseline and epic PRs. It carries the
 * release-note block first (ADR-0121), then the required sections (`PR_SECTIONS`: Summary,
 * Risks, How verified), so a managed repo's `release-note` check, which fails a PR without
 * them, always passes.
 */
import {
  parseReleaseNote,
  prSectionProblems,
  PR_SECTIONS,
  RELEASE_NOTE_CAPS,
  releaseNoteWords,
  renderPrSections,
} from "./release-note";

export interface AppPrNote {
  whatChanged: string;
  howItWorks: string;
  needsYou?: string;
  /** What could break if this merges, and how badly; "None" is a valid answer. */
  risks: string;
  /** What shows the change is right: the checks that run, what Andy reviews. */
  howVerified: string;
}

/**
 * The release-note block, then `summary` under "## Summary", then Risks and How verified.
 * Throws when a note field is empty or over its word cap, or a section is empty (a bug in the
 * caller's fixed text: its tests catch it before it ships).
 */
export function appPrBody(note: AppPrNote, summary: string): string {
  const lines = [
    `What changed: ${oneLine(note.whatChanged)}`,
    `How it works: ${oneLine(note.howItWorks)}`,
  ];
  if (note.needsYou) lines.push(`Needs you: ${oneLine(note.needsYou)}`);
  const body = `${lines.join("\n")}\n\n${renderPrSections({
    Summary: summary,
    Risks: note.risks,
    "How verified": note.howVerified,
  })}`;
  const problems = [...parseReleaseNote(body).problems, ...prSectionProblems(body)];
  if (problems.length > 0) throw new Error(`PR description: ${problems.join(" ")}`);
  return body;
}

/** Fallback text for a section an App description lacks (the last guard, AI-666). */
const FALLBACK: Record<(typeof PR_SECTIONS)[number]["heading"], (title: string) => string> = {
  Summary: (title) => `${oneLine(title) || "Changes"}, proposed by the Andy Intelligence App.`,
  Risks: () => "Not assessed by the App: read the diff before merging.",
  "How verified": () =>
    "The App wrote these files from its own templates; this repo's checks run on this PR.",
};

/**
 * The description, unchanged when it already passes the check; else with a generic release
 * note from the PR title first and any missing section added at the end (the last guard before
 * the App opens a PR, AI-529, AI-666).
 */
export function ensurePrFormat(title: string, body: string): string {
  let out = body;
  if (parseReleaseNote(out).problems.length > 0) {
    const subject = capWords(oneLine(title) || "Changes", RELEASE_NOTE_CAPS.whatChanged - 6);
    out = [
      `What changed: The Andy Intelligence App proposes: ${subject}`,
      "How it works: The App wrote these files from its own templates and opened this PR; the description below lists what changed and why.",
      "",
      out,
    ].join("\n");
  }
  const problems = prSectionProblems(out);
  const added = PR_SECTIONS.filter(({ heading }) =>
    problems.some((p) => p.startsWith(`"## ${heading}"`)),
  ).map(({ heading }) => `## ${heading}\n\n${FALLBACK[heading](title)}`);
  return added.length > 0 ? `${out.trimEnd()}\n\n${added.join("\n\n")}` : out;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function capWords(text: string, max: number): string {
  if (releaseNoteWords(text) <= max) return `${text.replace(/[.!?]+$/, "")}.`;
  return `${text.split(" ").slice(0, max).join(" ")}…`;
}
