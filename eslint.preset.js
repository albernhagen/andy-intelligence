// Shared strict ESLint preset (AI-497). This repo's eslint.config.js and every managed repo's use
// it; the baseline copies this file to managed repos unchanged (platform/baseline/manifest.json,
// managed), so change it here only. Existing violations live in eslint-suppressions.json (ESLint
// bulk suppressions), not in rule exceptions: a new violation fails, an old one waits for its fix.
//
// What it checks, beyond js + typescript-eslint recommended:
// - type-aware rules (typescript-eslint recommendedTypeChecked + a few strict ones);
// - layer boundaries (layers/boundaries): `layers` lists, per file glob, the imports those files
//   may not use; every layer a file matches applies, so overlapping layers add up;
// - import cycles (import-x/no-cycle, resolved through tsconfig paths and workspace packages);
// - file size: max-lines for source files, a higher one for tests.
import { posix, relative, sep } from "node:path";
import js from "@eslint/js";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importX from "eslint-plugin-import-x";
import { minimatch } from "minimatch";
import tseslint from "typescript-eslint";

// import-x's TypeScript settings, with the resolver swapped for the flat-config one below. No
// unused binding: a managed repo's own ESLint config may lint this file with plain rules (AI-529).
const importSettings = Object.fromEntries(
  Object.entries(importX.flatConfigs.typescript.settings).filter(
    ([key]) => key !== "import-x/resolver",
  ),
);

const TEST_FILES = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/test/**",
  "**/tests/**",
  "**/e2e/**",
  "**/testing/**",
  "**/fakes/**",
];

const toPosix = (p) => p.split(sep).join("/");

/**
 * layers/boundaries: reports an import (static, re-export or dynamic) that a layer the file belongs
 * to forbids. Options: `{ rootDir, layers }` as in strictPreset. A forbid glob is matched against
 * the import as written (`@app/db` also covers `@app/db/a/b`) and, for a relative import, the path it
 * points to from the repo root (`src/adapters/**`).
 */
export const layerBoundaries = {
  meta: {
    type: "problem",
    docs: { description: "Forbid imports across layer boundaries" },
    schema: false,
    messages: { forbidden: "'{{source}}' crosses a layer boundary: {{message}}" },
  },
  create(context) {
    const [{ rootDir, layers = [] } = {}] = context.options;
    const file = toPosix(relative(rootDir, context.filename));
    const matches = (path, globs = []) => globs.some((g) => minimatch(path, g, { dot: true }));
    const active = layers.filter((l) => matches(file, l.files) && !matches(file, l.ignores));
    if (active.length === 0) return {};
    const check = (node) => {
      const source = node.source?.value;
      if (typeof source !== "string") return;
      const targets = [source];
      if (source.startsWith(".")) targets.push(posix.join(posix.dirname(file), source));
      for (const layer of active) {
        // A forbid glob also covers everything under it: `@app/db` forbids `@app/db/a/b`.
        const under = layer.forbid.map((g) => `${g}/**`);
        if (targets.some((t) => matches(t, layer.forbid) || matches(t, under))) {
          context.report({
            node,
            messageId: "forbidden",
            data: { source, message: layer.message },
          });
        }
      }
    };
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
    };
  },
};

/**
 * @param {object} options
 * @param {string} options.rootDir The repo root (`import.meta.dirname` in eslint.config.js).
 * @param {string[]} [options.ignores] Globs never linted (dist and node_modules always are).
 * @param {string[]} [options.untyped] TS files no tsconfig includes (tool configs, .d.mts):
 *   linted without type information.
 * @param {{ files: string[], ignores?: string[], forbid: string[], message: string }[]} [options.layers]
 *   Layer boundaries: files matching `files` (minus `ignores`) may not import a module matching any
 *   `forbid` glob. A file in several layers gets every one's restrictions.
 * @param {{ source?: number, test?: number }} [options.maxLines] Default 600 and 1000.
 */
export function strictPreset({ rootDir, ignores = [], untyped = [], layers = [], maxLines = {} }) {
  const { source = 600, test = 1000 } = maxLines;
  return tseslint.config(
    { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", ...ignores] },
    js.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    {
      languageOptions: {
        parserOptions: {
          projectService: true,
          tsconfigRootDir: rootDir,
        },
      },
      plugins: { "import-x": importX },
      settings: {
        ...importSettings,
        "import-x/resolver-next": [createTypeScriptImportResolver({ alwaysTryTypes: true })],
      },
      rules: {
        "@typescript-eslint/no-unused-vars": [
          "error",
          { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
        ],
        "@typescript-eslint/consistent-type-imports": "error",
        "@typescript-eslint/switch-exhaustiveness-check": [
          "error",
          { considerDefaultExhaustiveForUnions: true },
        ],
        "@typescript-eslint/no-unnecessary-condition": "error",
        "@typescript-eslint/prefer-nullish-coalescing": "error",
        "@typescript-eslint/no-non-null-assertion": "error",
        "import-x/no-cycle": ["error", { ignoreExternal: true }],
        "import-x/no-self-import": "error",
        "max-lines": ["error", { max: source, skipBlankLines: true, skipComments: true }],
      },
    },
    {
      files: TEST_FILES,
      rules: {
        "max-lines": ["error", { max: test, skipBlankLines: true, skipComments: true }],
        // Tests poke at loose shapes (parsed JSON, mocks) and fakes implement async ports
        // synchronously; these rules cost more than they catch there.
        "@typescript-eslint/no-non-null-assertion": "off",
        "@typescript-eslint/require-await": "off",
        "@typescript-eslint/no-unsafe-assignment": "off",
        "@typescript-eslint/no-unsafe-member-access": "off",
        "@typescript-eslint/no-unsafe-call": "off",
        "@typescript-eslint/no-unsafe-argument": "off",
        "@typescript-eslint/no-unsafe-return": "off",
        "@typescript-eslint/unbound-method": "off",
      },
    },
    {
      // Plain JS has no types to check; neither do files outside every tsconfig.
      files: ["**/*.js", "**/*.mjs", "**/*.cjs", ...untyped],
      ...tseslint.configs.disableTypeChecked,
      rules: {
        ...tseslint.configs.disableTypeChecked.rules,
        "@typescript-eslint/consistent-type-imports": "off",
      },
    },
    {
      plugins: { layers: { rules: { boundaries: layerBoundaries } } },
      rules: { "layers/boundaries": ["error", { rootDir, layers }] },
    },
  );
}
