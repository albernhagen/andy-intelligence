/**
 * The Product and Architecture pages (AI-739, epic AI-737; design AI-765): their names, paths,
 * what each answers and the pages' own words, in one place, so a rename is a change to this file
 * alone. Section titles come from the domain's `SECTIONS` (AI-738).
 */

import type { SectionId, SectionPage } from "@andy/contracts";

export type DocPageKey = SectionPage;

export interface DocPage {
  key: DocPageKey;
  /** The sidebar link and the page's title. */
  label: string;
  /** What the page answers, under its title. */
  summary: string;
  /** The outline's heading over the sections agents read. */
  agentsReadLabel: string;
  /** The sections agents read, first on the page (AI-765). */
  agentsRead: readonly SectionId[];
}

export const DOC_PAGES: Readonly<Record<DocPageKey, DocPage>> = {
  product: {
    key: "product",
    label: "Product",
    summary: "What the product is, who it is for, what it does and how to use it.",
    agentsReadLabel: "Brief · agents read this",
    agentsRead: ["product.overview", "product.users", "product.goals"],
  },
  architecture: {
    key: "architecture",
    label: "Architecture",
    summary: "How it is built: components, tech, data, outside services and decisions.",
    agentsReadLabel: "Agents read before every build",
    agentsRead: ["architecture.overview", "architecture.constraints"],
  },
};

/** The pages' other words, here so a rename stays in this file. */
export const DOC_COPY = {
  restOfPage: "Rest of the page",
  edit: "Edit",
  save: "Save",
  discard: "Discard",
  send: "Send as one PR",
  pendingMark: "Pending",
  staleMark: "Out of date",
  fixWhy: "Why:",
  pendingStale:
    "Out of date: this section changed on the default branch after this edit was saved. Sending it replaces the newer text, so edit it or discard it first.",
  diffCounts: (added: number, removed: number) =>
    `${added} ${added === 1 ? "line" : "lines"} added, ${removed} removed`,
  showFull: "Show full text",
  showChanges: "Show changes",
  noTextChange: "Only blank lines or spacing change.",
  diffLabel: (title: string) => `Changes to ${title}`,
  changesLabel: "Pending changes",
  chars: (n: number, max: number) => `${n.toLocaleString()} of ${max.toLocaleString()} characters`,
  notSent: (n: number) => `${n} pending ${n === 1 ? "change" : "changes"}, not sent yet.`,
  inPullRequest: (n: number) => `${n} pending ${n === 1 ? "change is" : "changes are"} in`,
  modeMerge: "It merges by the project's merge mode.",
  keptMerge: (files: readonly string[]) =>
    `It changes owner-merge files (${files.join(", ")}), so Andy merges it.`,
  briefTrimmed: (titles: readonly string[]) =>
    `The brief keeps its word limits: ${titles.join(", ")} will be cut in the brief; the section keeps its full text.`,
  emptyMark: "Empty",
  changedMark: (day: string) => `Changed ${day}`,
  changedHint: "Changed since you last opened it. Press to mark it read.",
  unreadLabel: "Unread changes",
  seeWhatChanged: "See what changed",
  notConfirmed: "not confirmed yet",
  cut: "Cut at the read limit: the file has the rest.",
  cutFolder: (shown: number) =>
    `Shows the first ${shown} files by name; the folder on GitHub has the rest.`,
  mapIgnored: (problem: string) =>
    `docs/sections.json was ignored: ${problem}. The default layout shows instead.`,
  unreadable: (page: string) => `Couldn't read the ${page} page.`,
  fillLabel: "First fill",
  fillEmpty: (n: number) =>
    `${n} ${n === 1 ? "section has" : "sections have"} no text. An agent task can draft ${n === 1 ? "it" : "them"} from the repo; the drafts land here as pending changes and wait for your Send.`,
  fillRunning:
    "An agent task is drafting the empty sections from the repo. The drafts land here as pending changes.",
  fillFailed: (why: string) => `The first fill failed: ${why}`,
  fillStart: "Draft empty sections",
  fillAgain: "Start again",
  featuresFilter: "Filter features",
  featuresFilterHint: "Filter by a word in the title or text",
  noFeatureMatch: (word: string) => `No feature mentions "${word}".`,
  howItWorks: "How it works",
  howToUse: "How to use",
  notFeatureFormat: "Not in the expected format",
  notFeatureFormatHint: 'The file needs a "# title" first line and a "**How to use:**" line.',
  cutDocs: (shown: number) =>
    `Shows the first ${shown} by file name; the folder on GitHub has the rest.`,
  cutGlossary: "Cut at the read limit: the glossary folder on GitHub has the rest.",
  skipped: (paths: readonly string[]) =>
    `Left out, couldn't be read or parsed: ${paths.join(", ")}.`,
} as const;

/** What an empty section is for, shown in its place until its file is written (AI-765). */
export const EMPTY_PROMPT: Readonly<Record<SectionId, string>> = {
  "product.overview": "What is the product, and why does it exist?",
  "product.users": "Who uses this, and what limits them?",
  "product.goals": "What must it achieve, and what is it not for?",
  "product.features": "What does it do? One entry per feature: how it works and how to use it.",
  "product.glossary": "Which words mean one thing here?",
  "product.questions": "What is still undecided about the product?",
  "product.future":
    "What might come after version one? Written down, not planned until moved into Goals.",
  "architecture.overview": "How is it built, in a paragraph?",
  "architecture.components":
    "Which parts is it made of: what each owns, its tech and where it runs?",
  "architecture.data": "What does it store, and where?",
  "architecture.services": "Which outside services does it call, and for what?",
  "architecture.decisions": "Which decisions shaped it? One record per decision.",
  "architecture.constraints": "What limits every change: rules, quality bar, budgets?",
  "architecture.questions": "What is still undecided about how it is built?",
};
