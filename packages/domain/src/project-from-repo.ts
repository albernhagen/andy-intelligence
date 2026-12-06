import type { Repo } from "@andy/contracts";

/**
 * Add project from a repo (AI-562): the name and key a picked repo suggests, and the links for a
 * repo that doesn't exist yet. The web form fills its fields from `suggestProject` (both stay
 * editable); MCP `create_project` uses it when a repo is given without a key or name.
 */

const KEY_MAX = 10;
const KEY_SINGLE_WORD = 4;

/** The repo name's words: split on `-`, `_`, `.` and camelCase humps; digits stay attached. */
function words(repoName: string): string[] {
  return repoName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** "andy-intelligence" → "Andy Intelligence"; falls back to the repo name as it is. */
export function projectNameFromRepo(fullName: string): string {
  const repoName = fullName.split("/").pop() ?? fullName;
  const parts = words(repoName);
  if (parts.length === 0) return repoName;
  return parts.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/**
 * A ticket-key prefix (`[A-Z][A-Z0-9]{0,9}`): the initials of a multi-word name
 * ("andy-intelligence" → "AI"), else the first four characters ("medi" → "MEDI"). A key in
 * `taken` gets the lowest free digit suffix ("AI" → "AI2"). Never empty: "P" when nothing fits.
 */
export function projectKeyFromRepo(fullName: string, taken: Iterable<string> = []): string {
  const repoName = fullName.split("/").pop() ?? fullName;
  const parts = words(repoName).map((w) => w.toUpperCase());
  let base = parts.length > 1 ? parts.map((w) => w.charAt(0)).join("") : (parts[0] ?? "");
  if (parts.length === 1) base = base.slice(0, KEY_SINGLE_WORD);
  base = base.replace(/^[0-9]+/, "").slice(0, KEY_MAX);
  if (base === "") base = "P";
  const used = new Set([...taken].map((k) => k.toUpperCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = String(n);
    const key = base.slice(0, KEY_MAX - suffix.length) + suffix;
    if (!used.has(key)) return key;
  }
}

export interface ProjectSuggestion {
  name: string;
  key: string;
}

export function suggestProject(fullName: string, takenKeys: Iterable<string>): ProjectSuggestion {
  return { name: projectNameFromRepo(fullName), key: projectKeyFromRepo(fullName, takenKeys) };
}

/**
 * GitHub's new-repo page with the owner and name filled in (its `owner`, `name` and `visibility`
 * query parameters; managed repos must be public, ADR-0015's limits).
 */
export function newRepoUrl(owner: string | null, name?: string): string {
  const q = new URLSearchParams();
  if (owner) q.set("owner", owner);
  if (name) q.set("name", name);
  q.set("visibility", "public");
  return `https://github.com/new?${q.toString()}`;
}

/** One repo the App can see, for the Add project picker. */
export interface RepoChoice extends Repo {
  /** Key of the project that already has this repo; null when it is free. */
  project: string | null;
  /** Name and key the form fills in when this repo is picked. */
  suggested: ProjectSuggestion;
}

/** The installed repos, each with its owning project (if any) and its suggested name and key. */
export function repoChoices(
  repos: readonly Repo[],
  projects: readonly { key: string; repos: readonly string[] }[],
): RepoChoice[] {
  const owners = new Map<string, string>();
  for (const p of projects) for (const r of p.repos) owners.set(r.toLowerCase(), p.key);
  const keys = projects.map((p) => p.key);
  return repos.map((r) => ({
    ...r,
    project: owners.get(r.fullName.toLowerCase()) ?? null,
    suggested: suggestProject(r.fullName, keys),
  }));
}
