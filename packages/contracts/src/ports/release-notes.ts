import { z } from "zod";
import { Timestamp } from "../entities/common";
import { MergeMode } from "../entities/merge-mode";
import { ReleaseNote } from "../entities/release-notes";
import { SectionId, SectionPage } from "../entities/sections";

// ── ReleaseNoteStore ─────────────────────────────────────────────────────────
// One release note per PR merged into a project's default branch (AI-159, ADR-0121).

/** At most this many notes per `listForProject` call (ADR-0028). */
export const RELEASE_NOTE_LIST_MAX = 200;

export interface ReleaseNoteWindow {
  /** Inclusive lower bound on `mergedAt`; none when unset. */
  since?: string;
  /** Exclusive upper bound on `mergedAt`; none when unset. */
  until?: string;
  /** Capped at RELEASE_NOTE_LIST_MAX. */
  limit?: number;
}

export interface ReleaseNoteStore {
  /** Stores the note under its id, replacing any note for the same PR (a redelivery). */
  put(note: ReleaseNote): Promise<ReleaseNote>;
  /** Stores the note only when the PR has none yet (the backfill never overwrites). */
  create(note: ReleaseNote): Promise<"created" | "exists">;
  get(projectId: string, id: string): Promise<ReleaseNote | null>;
  /** The project's notes merged inside the window, newest merge first, at most `limit`. */
  listForProject(projectId: string, window?: ReleaseNoteWindow): Promise<ReleaseNote[]>;
}

// ── What's new (read model) ──────────────────────────────────────────────────
// The What's new page and the MCP `whats_new` tool: project status per milestone epic, then the
// window's release notes. Computed on read, never stored.

/**
 * Default and longest window, in days (ADR-0028: bounds one read).
 * @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const WHATS_NEW_DEFAULT_DAYS = 14;
/** @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export const WHATS_NEW_MAX_DAYS = 90;
/**
 * Tickets named under "Needs you" (the count covers all).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const WHATS_NEW_NEEDS_YOU_MAX = 10;

export const WhatsNewMilestone = z.object({
  key: z.string(),
  title: z.string(),
  done: z.number().int(),
  inReview: z.number().int(),
  inProgress: z.number().int(),
  notStarted: z.number().int(),
  /** Its tickets waiting on Andy. */
  needsYou: z.number().int(),
});
export type WhatsNewMilestone = z.infer<typeof WhatsNewMilestone>;

export const WhatsNewNote = ReleaseNote.extend({
  /** The top-level epic over the note's ticket, read now (tickets can move). */
  epicKey: z.string().nullable(),
  epicTitle: z.string().nullable(),
});
export type WhatsNewNote = z.infer<typeof WhatsNewNote>;

// ── What changed (AI-784) ───────────────────────────────────────────────────
// Since Andy last looked, in two groups: product (features, the Product page) and tech
// (architecture, decisions, infra). Built on read from the window's release notes and the section
// files each PR changed: no model call.

/** What an entry is about: a feature, another Product section, a decision, Architecture, infra. */
export const WhatChangedKind = z.enum(["feature", "product", "decision", "architecture", "infra"]);
export type WhatChangedKind = z.infer<typeof WhatChangedKind>;

export const WhatChangedEntry = z.object({
  kind: WhatChangedKind,
  /** The page whose section it links to. */
  page: SectionPage,
  /** The section it links to, by the default layout; the page maps `paths` by its own layout. */
  sectionId: SectionId,
  /** The note's "What changed", else the PR title. Untrusted PR text: shown as text. */
  text: z.string(),
  /** The note's "How it works": how to use it or what it affects; null when none. */
  detail: z.string().nullable(),
  /** The section files (and infra files) in this group the PR changed. */
  paths: z.array(z.string()),
  prNumber: z.number().int().positive(),
  prUrl: z.url(),
  ticketKey: z.string().nullable(),
  mergedAt: Timestamp,
});
export type WhatChangedEntry = z.infer<typeof WhatChangedEntry>;

/** A merge that changed code but no section: its page may be out of date. */
export const WhatChangedDrift = z.object({
  prNumber: z.number().int().positive(),
  prUrl: z.url(),
  prTitle: z.string(),
  ticketKey: z.string().nullable(),
  mergedAt: Timestamp,
});
export type WhatChangedDrift = z.infer<typeof WhatChangedDrift>;

export const WhatChanged = z.object({
  /** Newest merge first. */
  product: z.array(WhatChangedEntry),
  tech: z.array(WhatChangedEntry),
  drift: z.array(WhatChangedDrift),
});
export type WhatChanged = z.infer<typeof WhatChanged>;

export const WhatsNew = z.object({
  projectKey: z.string(),
  /** The project's saved merge mode now (AI-218); null: none saved, so nothing merges. */
  mergeMode: MergeMode.nullable(),
  window: z.object({ from: Timestamp, to: Timestamp }),
  /** Every top-level epic with tickets under it, in board order. */
  milestones: z.array(WhatsNewMilestone),
  needsYou: z.object({
    count: z.number().int(),
    tickets: z.array(z.object({ key: z.string(), title: z.string() })),
  }),
  /** Newest merge first; only the filtered epic's when `epic` was given. */
  notes: z.array(WhatsNewNote),
  /** AI-784: the same notes as What changed, product and tech, for Insights' State view. */
  changes: WhatChanged,
  /** The note read cap was reached: older notes in the window are missing. */
  truncated: z.boolean(),
});
export type WhatsNew = z.infer<typeof WhatsNew>;
