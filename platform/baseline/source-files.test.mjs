// Pre-PR validation of the baseline's own files (AI-529). The App copies them into managed repos
// verbatim (drift is an exact comparison, ADR-0192), so they are checked here, at the source,
// against what a managed repo's own checks run: `prettier --check .` with the baseline's
// .prettierrc.json, and ESLint. A managed repo may lint them with its own config rather than the
// shared preset, so JavaScript files must pass ESLint's recommended rules with no project config
// (MEDI PR 10: eslint.preset.js failed no-unused-vars).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import { ESLint } from "eslint";
import * as prettier from "prettier";
import { describe, expect, it } from "vitest";
import { DEPLOY_KINDS, ENVIRONMENTS, renderFiles } from "./files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");
const manifest = JSON.parse(read("platform/baseline/manifest.json"));
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** Every file the baseline can write, by target path, across deploy kinds and environments. */
function allRendered() {
  const files = new Map();
  for (const deployKind of DEPLOY_KINDS) {
    for (const environments of ENVIRONMENTS) {
      const r = renderFiles(manifest, read, { sha: SHA, ref: "v1.0.0", deployKind, environments });
      for (const f of [...r.managed, ...r.seed, ...r.starter]) {
        files.set(`${f.path} (${deployKind}, ${environments})`, f);
      }
    }
  }
  return [...files.values()];
}

// Globals a Node script may use; anything else is a real undefined name.
const NODE_GLOBALS = Object.fromEntries(
  [
    "process",
    "console",
    "Buffer",
    "URL",
    "URLSearchParams",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "fetch",
    "structuredClone",
    "AbortController",
    "TextEncoder",
    "TextDecoder",
    "globalThis",
  ].map((g) => [g, "readonly"]),
);

describe("baseline source files pass a managed repo's checks (AI-529)", () => {
  const files = allRendered();

  it("GivenEveryBaselineFile_WhenCheckedWithTheBaselinePrettierConfig_ThenEachIsFormatted", async () => {
    const options = JSON.parse(read(".prettierrc.json"));
    const unformatted = [];
    for (const f of files) {
      const { inferredParser } = await prettier.getFileInfo(f.path);
      if (!inferredParser) continue;
      if (!(await prettier.check(f.content, { ...options, filepath: f.path }))) {
        unformatted.push(f.path);
      }
    }
    expect(unformatted).toEqual([]);
  });

  it("GivenEveryBaselineJsFile_WhenLintedWithPlainRecommendedRules_ThenNoProblems", async () => {
    const eslint = new ESLint({
      cwd: ROOT,
      overrideConfigFile: true,
      overrideConfig: [
        js.configs.recommended,
        {
          languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: NODE_GLOBALS },
        },
      ],
    });
    const scripts = [...new Map(files.map((f) => [f.path, f])).values()].filter((f) =>
      /\.(js|mjs|cjs)$/.test(f.path),
    );
    expect(scripts.map((f) => f.path)).toContain("eslint.preset.js");
    const problems = [];
    for (const f of scripts) {
      const [result] = await eslint.lintText(f.content, {
        filePath: path.join(ROOT, "lint-check", f.path),
      });
      for (const m of result?.messages ?? [])
        problems.push(`${f.path}:${m.line} ${m.ruleId}: ${m.message}`);
    }
    expect(problems).toEqual([]);
  });
});
