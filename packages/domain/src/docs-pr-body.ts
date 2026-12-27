import type { CodeHost } from "@andy/contracts";
import { appPrBody } from "./app-pr-note";
import { withBriefKeptNote } from "./brief-build";

/** The docs PR's description (AI-740): its release note, Summary, Risks and How verified. */

const DOCS_PR_NOTE = {
  whatChanged: "Product and architecture sections are updated with the edits saved on their pages.",
  howItWorks:
    "Andy Intelligence kept each saved section edit as a pending change and wrote them into the files that back the sections, in this one PR.",
  risks:
    "Docs only: markdown under docs/. Agents read these sections, so a wrong line misleads planning until it is fixed.",
  howVerified:
    "Written from the saved section text; this repo's checks run on this PR. Andy read each edit before saving it.",
};

const FIRST_FILL_PR_NOTE = {
  whatChanged:
    "Product and architecture sections that had no text get a first draft, written by an agent from this repo.",
  howItWorks:
    "A read-only agent task read the repo, the brief, the architecture docs and the ADRs, and drafted each empty section; Andy read the drafts and sent them, written into the files that back them, in this one PR.",
  risks:
    "Docs only: markdown under docs/. The drafts are an agent's reading of the repo: a wrong line misleads planning until it is fixed. No section that had text is changed.",
  howVerified:
    "Only sections with no text on the default branch were written; this repo's checks run on this PR. Read each draft before merging.",
};

/** A new docs PR's description; `briefKept` names the brief answers it left as they were (AI-1304). */
export function docsPrBody(
  drafted: boolean,
  summary: string,
  briefKept: readonly string[],
): string {
  return withBriefKeptNote(
    appPrBody(drafted ? FIRST_FILL_PR_NOTE : DOCS_PR_NOTE, summary),
    briefKept,
  );
}

/** An open docs PR's description with its brief note set to `briefKept`; unchanged, not written. */
export async function noteBriefKept(
  host: CodeHost,
  repo: string,
  number: number,
  briefKept: readonly string[],
): Promise<void> {
  await host.editPullRequestBody(repo, number, (body) => {
    const next = withBriefKeptNote(body, briefKept);
    return next === body ? null : next;
  });
}
