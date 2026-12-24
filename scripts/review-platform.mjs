// Platform findings (AI-684, ADR-0562): in a managed repo, a review finding that names a
// platform-managed file (the baseline manifest's `managed` list, compared byte for byte) which the
// PR didn't change is the platform's to fix, not the PR's. The managed repo's agents can't edit
// that file, so the finding would hold every PR there. The review gate shows such findings apart
// and doesn't count them; the control plane marks them the same way when it records them (its own
// read of the PR's files) and files them as platform feedback in project AI.
//
// Fail closed: no manifest, no changed-file list, or the platform's own repo means no finding is a
// platform finding, so the gate judges every finding as before.
import { readFileSync } from "node:fs";

/** A finding's `file` as a repo path: no leading `./` or `/`, no `:line` suffix. */
export function findingPath(file) {
  if (typeof file !== "string") return "";
  return file
    .trim()
    .replace(/^(\.\/|\/)+/, "")
    .replace(/:\d+(-\d+)?$/, "");
}

/**
 * The platform-managed paths for `repo` from the baseline manifest (`managed`): empty for the
 * platform's own repo (`source`), where those files are ordinary files its PRs fix.
 */
export function platformPaths(manifest, repo) {
  const source = typeof manifest?.source === "string" ? manifest.source.toLowerCase() : "";
  if (!source || !repo || String(repo).toLowerCase() === source) return new Set();
  const managed = Array.isArray(manifest.managed) ? manifest.managed : [];
  return new Set(managed.map((m) => m?.path).filter((p) => typeof p === "string" && p !== ""));
}

/**
 * Security findings these severities always count, even on a platform file: the reviewer read the
 * untrusted diff, so a real vulnerability must never pass by being pinned on an unchanged file.
 */
export const ALWAYS_BLOCKING = new Set(["critical", "high"]);

/** Whether a finding names a platform-managed file the PR didn't change (never critical/high). */
export function isPlatformFinding(finding, context) {
  if (!context || ALWAYS_BLOCKING.has(finding?.severity)) return false;
  const path = findingPath(finding?.file);
  return path !== "" && context.platform.has(path) && !context.changed.has(path);
}

/**
 * The gate's platform context from files: MANIFEST (the pinned baseline's manifest.json), CHANGED
 * (the PR's changed paths, one per line, old and new names of a rename) and REPO. Null when any is
 * missing or unreadable, or when nothing is platform-managed here.
 */
export function readPlatformContext({ manifestFile, changedFile, repo }) {
  if (!manifestFile || !changedFile || !repo) return null;
  let manifest;
  let changedText;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    changedText = readFileSync(changedFile, "utf8");
  } catch {
    return null;
  }
  const platform = platformPaths(manifest, repo);
  if (platform.size === 0) return null;
  const changed = new Set(
    changedText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  // An empty list means the diff couldn't be read: judge every finding as before.
  if (changed.size === 0) return null;
  return { platform, changed };
}
