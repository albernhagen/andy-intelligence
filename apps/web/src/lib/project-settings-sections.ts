/**
 * The project settings page's sections (AI-372), in the order the sidebar and the page list them
 * (AI-528): the ones Andy changes most first, the reference ones last. Each opens by its hash
 * (`/p/<id>/settings#limits`), so a section can be linked.
 */
export const PROJECT_SETTINGS_SECTIONS = [
  { id: "setup", title: "Setup", what: "Where this project's plan and setup stand." },
  { id: "automation", title: "Automation", what: "What runs on its own, and what waits for you." },
  {
    id: "models",
    title: "Models",
    what: "Which models this project's steps run on: tiers, step tiers and providers.",
  },
  { id: "limits", title: "Limits", what: "How much this project may do at once, ask and spend." },
  { id: "defaults", title: "Defaults", what: "What a ticket gets when it has no pick of its own." },
  {
    id: "baseline",
    title: "Platform files",
    what: "Each repo's files and GitHub settings and how to fix them, then each platform file and rule followed, off or kept local.",
  },
  { id: "logo", title: "Logo", what: "The mark shown wherever this project is named." },
  {
    id: "changes",
    title: "Changes",
    what: "Every settings change, newest first; Revert writes the old value back.",
  },
] as const;

export type ProjectSettingsSectionId = (typeof PROJECT_SETTINGS_SECTIONS)[number]["id"];

/** Automation unless the hash names another section. */
export const DEFAULT_PROJECT_SETTINGS_SECTION: ProjectSettingsSectionId = "automation";

/** Old section hashes still linked from bookmarks and emails (AI-507: Routing became Models). */
const RENAMED: Record<string, ProjectSettingsSectionId> = { routing: "models" };

/**
 * Sections that left project settings for an all-projects page (AI-1238: Notifications, so phone,
 * digest and each project's Needs-you email have one home). Old hashes and paths land there.
 */
const MOVED_OUT: Record<string, string> = {
  notifications: "/settings/notifications",
  email: "/settings/notifications",
};

/** The all-projects page an old section hash or path now opens; own keys only. */
export function movedOutSection(raw: string): string | undefined {
  const key = raw.replace(/^#/, "").toLowerCase();
  return Object.hasOwn(MOVED_OUT, key) ? MOVED_OUT[key] : undefined;
}

/** The section an old hash now names; own keys only, so `#constructor` isn't a section. */
export function renamedSection(raw: string): ProjectSettingsSectionId | undefined {
  return Object.hasOwn(RENAMED, raw) ? RENAMED[raw] : undefined;
}

/** The section a URL hash opens: a known id, a renamed one, else the default. */
export function projectSettingsSection(hash: string): ProjectSettingsSectionId {
  const raw = hash.replace(/^#/, "");
  const id = renamedSection(raw) ?? raw;
  return PROJECT_SETTINGS_SECTIONS.some((s) => s.id === id)
    ? (id as ProjectSettingsSectionId)
    : DEFAULT_PROJECT_SETTINGS_SECTION;
}

/** AI-695: the hash a `/settings/<section>` path opens: a known or renamed section, else the default. */
export function settingsSectionHash(section: string): ProjectSettingsSectionId {
  return projectSettingsSection(section.toLowerCase());
}

/** Baseline's count in the settings nav and section header (AI-586): items off or kept local. */
export const deviationLabel = (n: number) => `${n} ${n === 1 ? "deviation" : "deviations"}`;
