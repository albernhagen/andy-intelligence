#!/usr/bin/env node
// AI-1114 (ADR-0608): which of a PR's changed files the secrets check guards. Reads
// `git diff --name-status -M` lines on stdin (a rename counts under both names) and prints the
// matching paths, one per line. Runs in a job with no secrets; the control plane makes the real
// decision, so this only decides how the review checks report.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** The guarded globs, from paths.json next to this script. */
export function guardedGlobs() {
  return JSON.parse(readFileSync(join(here, "paths.json"), "utf8")).paths;
}

/** `*` within a segment, `**` across them, a leading `**\/` for any directories. Case-insensitive. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else {
        out += ".*";
      }
    } else if (c === "*") {
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "i");
}

/** Paths in `--name-status` output (tab-separated; renames and copies list both names). */
export function changedPaths(nameStatus) {
  return nameStatus
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => line.split("\t").slice(1));
}

/** The changed paths the secrets check guards, each once. */
export function guarded(paths, globs = guardedGlobs()) {
  const res = globs.map(globToRegExp);
  return [...new Set(paths.filter((p) => res.some((re) => re.test(p))))];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const hit = guarded(changedPaths(readFileSync(0, "utf8")));
  process.stdout.write(hit.map((p) => `${p}\n`).join(""));
}
