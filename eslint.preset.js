// Shared strict ESLint preset (AI-497). This repo's eslint.config.js and every managed repo's use
// it; the baseline copies this file to managed repos unchanged (platform/baseline/manifest.json,
// managed), so change it here only. Its rules' tests live in albernhagen/andy-intelligence,
// scripts/eslint-preset.test.mjs; managed repos don't get them. Existing violations live in eslint-suppressions.json (ESLint
// bulk suppressions), not in rule exceptions: a new violation fails, an old one waits for its fix.
// No rule's suppressed count may rise (scripts/ratchet.mjs, AI-823).
//
// What it checks, beyond js + typescript-eslint recommended:
// - type-aware rules (typescript-eslint recommendedTypeChecked + a few strict ones);
// - layer boundaries (layers/boundaries): `layers` lists, per file glob, the imports those files
//   may not use; every layer a file matches applies, so overlapping layers add up;
// - import cycles (import-x/no-cycle, resolved through tsconfig paths and workspace packages);
// - file size: max-lines for source files, a higher one for tests;
// - function size (`functionLimits`, AI-822): complexity, max-lines-per-function and max-params
//   in non-test files; off unless the repo's eslint.config.js turns it on, so a repo whose old code
//   breaks a limit takes the preset without going red, then baselines those findings and opts in;
// - one domain language (glossary/terms): `glossary` bans synonyms of the project's glossary terms
//   in user-facing strings (string literals, template text, JSX text) of the files it lists;
// - capped reads (reads/bounded, AI-824): `boundedReads` lists the data-layer files where a
//   Firestore collection or query `.get()` needs a `.limit()` or a `bounded-by:` comment.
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

// Function limits (AI-822): cyclomatic complexity, code lines (blank lines and comments skipped)
// and parameters per function. A function over one is easier to read split up.
const FUNCTION_LIMITS = { complexity: 15, lines: 100, params: 5 };

/** The rules for `functionLimits`: `true` takes the defaults, an object overrides some. */
export function functionLimitRules(limits) {
  const { complexity, lines, params } = { ...FUNCTION_LIMITS, ...(limits === true ? {} : limits) };
  return {
    complexity: ["error", { max: complexity }],
    "max-lines-per-function": ["error", { max: lines, skipBlankLines: true, skipComments: true }],
    "max-params": ["error", { max: params }],
  };
}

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

// Strings that name code, not copy: imports, TS literal types, object keys, and JSX attributes
// that never reach a reader (class names, ids, routes, test ids).
const CODE_ATTRIBUTE =
  /^(class(Name)?|id|key|href|to|src|type|name|role|htmlFor|data-.*|aria-(controls|describedby|labelledby))$/;
// Keys whose string value is shown as copy.
const COPY_KEY =
  /^(title|label|text|message|description|placeholder|alt|tooltip|heading|headline|summary|caption|what)$/;
const CODE_CALLS = new Set(["log", "describe", "it", "test"]);
const isCodeString = (node) => {
  const p = node.parent;
  if (!p) return false;
  // One lowercase word and nothing else ("baseline" as a query key or stored entity): an id.
  // Not where a reader sees it whole: a JSX attribute's value, plain or in braces (`label={"story"}`,
  // through `?:` and `&&`), unless the attribute names code, or the value of a property whose key
  // names copy (`title: "story"`). Other properties and returned values stay exempt: `kind: "sync"`,
  // `return "all-clean"` are ids.
  let up = p.type === "TemplateLiteral" ? p : node;
  while (
    ["ConditionalExpression", "LogicalExpression", "JSXExpressionContainer"].includes(
      up.parent?.type,
    )
  ) {
    up = up.parent;
  }
  const owner = up.parent;
  const shown =
    (owner?.type === "JSXAttribute" && !CODE_ATTRIBUTE.test(String(owner.name.name))) ||
    (owner?.type === "Property" &&
      owner.value === up &&
      COPY_KEY.test(String(owner.key.name ?? owner.key.value)));
  if (node.type === "Literal" && !shown && /^[a-z][a-z0-9_-]*$/.test(String(node.value))) {
    return true;
  }
  // A template with no space anywhere in its text (`dispatch:${id}`, `runner:${id}`): a key.
  if (
    !shown &&
    p.type === "TemplateLiteral" &&
    p.quasis.every((q) => !/\s/.test(q.value.cooked ?? ""))
  ) {
    return true;
  }
  if (p.type === "ImportDeclaration" || p.type === "ExportNamedDeclaration") return true;
  if (p.type === "ExportAllDeclaration" || p.type === "ImportExpression") return true;
  if (p.type === "TSLiteralType" || p.type === "TSExternalModuleReference") return true;
  if (p.type === "Property" && p.key === node && !p.computed) return true;
  if (p.type === "JSXAttribute") return CODE_ATTRIBUTE.test(String(p.name.name));
  // Compared with a value (`id === "baseline"`, `case "baseline":`): an id, never shown.
  if (p.type === "BinaryExpression" && /^[!=]==?$/.test(p.operator)) return true;
  if (p.type === "SwitchCase" && p.test === node) return true;
  // Log lines (`log(…)`, `console.*(…)`, objects passed to them) are read by whoever runs the
  // app, in its logs; test names (`describe`, `it`, `test`) by developers: code, not copy.
  for (let at = node, up = node.parent; up; at = up, up = up.parent) {
    if (up.type.startsWith("Function") || up.type === "ArrowFunctionExpression") break;
    if (up.type !== "CallExpression" || !up.arguments.includes(at)) continue;
    const c = up.callee;
    if (c.type === "Identifier" && CODE_CALLS.has(c.name)) return true;
    if (c.type === "MemberExpression" && c.object.type === "Identifier") {
      if (c.object.name === "console" || CODE_CALLS.has(c.object.name)) return true;
    }
  }
  return false;
};

/**
 * glossary/terms: reports a banned synonym of a glossary term in a user-facing string. Options:
 * `{ terms: [{ banned, use }] }`; `banned` is a regex source matched case-insensitively as whole
 * words ("stor(y|ies)"), `use` the glossary term the message suggests. A word joined to a path,
 * id or class name by `-`, `/`, `.`, `#` or `_` ("baseline-config", "platform/baseline/"), or a
 * string that is one lowercase word, is part of a name, not copy, except as a JSX attribute's value
 * or a copy key's value (`label="story"`, `title: "story"`), which a reader sees whole. Comments, identifiers, `code spans`, compared values and log lines are code,
 * never copy, so they are not checked.
 */
export const glossaryTerms = {
  meta: {
    type: "suggestion",
    docs: { description: "Use the glossary's term, not a synonym, in user-facing strings" },
    schema: false,
    messages: {
      synonym: "'{{word}}' is not a glossary term: say '{{use}}' (the project glossary).",
    },
  },
  create(context) {
    const [{ terms = [] } = {}] = context.options;
    const patterns = terms.map((t) => ({
      re: new RegExp(`(?<![\\w./#-])(${t.banned})(?![\\w/-]|\\.\\w)`, "i"),
      use: t.use,
    }));
    if (patterns.length === 0) return {};
    const check = (node, text) => {
      if (typeof text !== "string" || isCodeString(node)) return;
      // A `code span` names a field or command, not a concept.
      const copy = text.replace(/`[^`]*`/g, "");
      for (const { re, use } of patterns) {
        const m = re.exec(copy);
        if (m) context.report({ node, messageId: "synonym", data: { word: m[0], use } });
      }
    };
    return {
      Literal: (node) => check(node, node.value),
      TemplateElement: (node) => check(node, node.value.cooked),
      JSXText: (node) => check(node, node.value),
    };
  },
};

// Firestore's types by name (Admin SDK, @google-cloud/firestore). A query or collection read
// lists every match; a document read or an aggregate returns one result, and a vector query
// carries its own required limit.
const QUERY_TYPES = new Set(["Query", "CollectionReference", "CollectionGroup"]);
const SINGLE_TYPES = new Set(["DocumentReference", "AggregateQuery", "VectorQuery"]);
const SINGLE_CALLS = new Set(["doc", "count", "aggregate"]);
const LIMIT_CALLS = new Set(["limit", "limitToLast"]);
const BOUNDED_BY = /\bbounded-by:\s*\S/;

const memberName = (node) =>
  node.type === "MemberExpression" && !node.computed ? node.property.name : undefined;

/** "query", "single" or "other" from the receiver's TypeScript type; null without type information. */
function readKind(context, receiver) {
  const services = context.sourceCode.parserServices;
  if (!services?.program || !services.esTreeNodeToTSNodeMap) return null;
  const checker = services.program.getTypeChecker();
  const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(receiver));
  const names = (type.isUnion() ? type.types : [type]).flatMap((t) => [
    t.getSymbol()?.getName() ?? "",
    t.aliasSymbol?.getName() ?? "",
  ]);
  if (names.some((n) => QUERY_TYPES.has(n))) return "query";
  if (names.some((n) => SINGLE_TYPES.has(n))) return "single";
  // `any` or an unresolved import: fall back to reading the code.
  return names.every((n) => n === "") ? null : "other";
}

/** True when a `.limit()` or `.limitToLast()` call sits anywhere in the receiver's chain. */
function hasLimit(receiver) {
  for (let node = receiver; node;) {
    if (node.type === "CallExpression") node = node.callee;
    else if (node.type === "MemberExpression") {
      if (LIMIT_CALLS.has(memberName(node))) return true;
      node = node.object;
    } else if (node.type === "ChainExpression") node = node.expression;
    else return false;
  }
  return false;
}

/** The statement (or class field) a node sits in: a `bounded-by:` comment above it covers it. */
function enclosingStatement(node) {
  let up = node;
  while (up.parent && !/(Statement|Declaration|PropertyDefinition)$/.test(up.type)) up = up.parent;
  return up;
}

/**
 * reads/bounded: reports a zero-argument `.get()` on a Firestore collection or query with no
 * `.limit()` or `.limitToLast()` in its chain (AI-824, ADR-0191: caps on reads). A document read,
 * `count()` and other aggregates pass. So does a read with a `bounded-by: <why>` comment on the
 * line above its statement or anywhere in it. With type information (typed TS files) the
 * receiver's type decides what is a query; without it, any `.get()` whose receiver is not a
 * `.doc()`, `.count()` or `.aggregate()` call counts as one.
 */
export const readsBounded = {
  meta: {
    type: "problem",
    docs: { description: "Cap every Firestore collection or query read with a limit" },
    schema: false,
    messages: {
      unbounded:
        "Unbounded read: add .limit(n) to this query, or a `// bounded-by: <why>` comment saying why it can't grow (ADR-0191).",
    },
  },
  create(context) {
    const source = context.sourceCode;
    // A comment on the line above counts only when it stands alone there: a trailing comment
    // belongs to the code before it on its own line, not to the next statement.
    const excuses = source
      .getAllComments()
      .filter((c) => BOUNDED_BY.test(c.value))
      .map((c) => {
        const before = source.getTokenBefore(c, { includeComments: false });
        return { line: c.loc.end.line, alone: before?.loc.end.line !== c.loc.start.line };
      });
    const excused = (node) => {
      const start = enclosingStatement(node).loc.start.line;
      return excuses.some(
        ({ line, alone }) =>
          (line === start - 1 && alone) || (line >= start && line <= node.loc.end.line),
      );
    };
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (memberName(callee) !== "get" || node.arguments.length > 0) return;
        const receiver = callee.object;
        const kind = readKind(context, receiver);
        if (kind === "single" || kind === "other") return;
        if (kind === null && receiver.type === "CallExpression") {
          if (SINGLE_CALLS.has(memberName(receiver.callee))) return;
        }
        if (hasLimit(receiver) || excused(node)) return;
        context.report({ node: callee.property, messageId: "unbounded" });
      },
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
 * @param {boolean | { complexity?: number, lines?: number, params?: number }} [options.functionLimits]
 *   Off by default. `true`: a non-test function may have cyclomatic complexity 15, 100 code lines
 *   and 5 parameters at most; an object changes some of those. Tests get no function limits.
 * @param {{ files: string[], ignores?: string[], terms: { banned: string, use: string }[] }} [options.glossary]
 *   One domain language: in `files` (minus `ignores` and tests), a user-facing string may not use a
 *   `banned` word; the message names the glossary term to `use` instead.
 * @param {{ files: string[], ignores?: string[] }} [options.boundedReads] Off by default. In
 *   `files` (minus `ignores` and tests), a Firestore collection or query `.get()` needs a
 *   `.limit()` in its chain or a `bounded-by: <why>` comment (reads/bounded, AI-824).
 */
export function strictPreset({
  rootDir,
  ignores = [],
  untyped = [],
  layers = [],
  maxLines = {},
  glossary = null,
  functionLimits = false,
  boundedReads = null,
}) {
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
        ...(functionLimits ? functionLimitRules(functionLimits) : {}),
      },
    },
    {
      files: TEST_FILES,
      rules: {
        "max-lines": ["error", { max: test, skipBlankLines: true, skipComments: true }],
        // A describe block is one long function by design; tests get no function limits.
        complexity: "off",
        "max-lines-per-function": "off",
        "max-params": "off",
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
    ...(glossary
      ? [
          {
            files: glossary.files,
            ignores: [...(glossary.ignores ?? []), ...TEST_FILES],
            plugins: { glossary: { rules: { terms: glossaryTerms } } },
            rules: { "glossary/terms": ["error", { terms: glossary.terms }] },
          },
        ]
      : []),
    ...boundedReadsConfigs(boundedReads),
  );
}

/** reads/bounded on `files` (minus `ignores` and tests); nothing when no files are listed. */
function boundedReadsConfigs(options) {
  if (!options?.files?.length) return [];
  return [
    {
      files: options.files,
      ignores: [...(options.ignores ?? []), ...TEST_FILES],
      plugins: { reads: { rules: { bounded: readsBounded } } },
      rules: { "reads/bounded": "error" },
    },
  ];
}
