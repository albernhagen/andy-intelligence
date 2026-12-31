// Path globs shared by the executor's profile and publish scripts (split out of
// executor-publish-paths.mjs by AI-1471, so the profile can use them without an import cycle).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** A gitignore-style glob as a regex over repo-relative paths: double-star slash = any dirs, `*` within one. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Whether any of the rule's paths (`//...`) matches a file, relative to `root`, that the PR changes. */
export function matchesPrFile(rulePaths, root, prFiles) {
  const anchor = `/${resolve(root)}`.replace(/\/+$/, "");
  const files = prFiles.map((f) => `${anchor}/${f}`);
  return rulePaths.map(globToRegExp).some((re) => files.some((f) => re.test(f)));
}

/** The paths a NUL-separated list file holds; none without a file. */
export function readPaths(file) {
  if (!file) return [];
  return readFileSync(file, "utf8")
    .split("\0")
    .filter((path) => path !== "");
}
