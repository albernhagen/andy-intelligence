// The shared preset's own rules: layers/boundaries (AI-497): a file gets every layer it matches;
// glossary/terms (AI-635): user-facing strings use the glossary's term, not a synonym;
// functionLimits (AI-822): complexity, code lines and parameters per non-test function.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ESLint, RuleTester } from "eslint";
import { describe, expect, it } from "vitest";
import {
  functionLimitRules,
  glossaryTerms,
  layerBoundaries,
  strictPreset,
} from "../eslint.preset.js";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2023,
    sourceType: "module",
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const rootDir = "/repo";
const layers = [
  { files: ["src/**"], forbid: ["src/adapters/**"], message: "no adapters" },
  { files: ["src/domain/**"], forbid: ["@app/http", "@app/http/*"], message: "no http" },
  { files: ["src/ui/**"], ignores: ["src/ui/test/**"], forbid: ["@app/db"], message: "no db" },
];
const options = [{ rootDir, layers }];
const at = (path) => `${rootDir}/${path}`;

describe("layers/boundaries", () => {
  tester.run("boundaries", layerBoundaries, {
    valid: [
      { code: 'import x from "@app/http";', filename: at("src/other/a.js"), options },
      { code: 'import x from "@app/db";', filename: at("src/ui/test/h.js"), options },
      { code: 'import x from "../ports/p.js";', filename: at("src/domain/a.js"), options },
      { code: 'import x from "./adapters/a.js";', filename: at("scripts/a.js"), options },
    ],
    invalid: [
      {
        // Overlapping layers add up: src/** and src/domain/** both apply.
        code: 'import a from "../adapters/db.js";\nimport h from "@app/http/client";',
        filename: at("src/domain/a.js"),
        options,
        errors: [{ messageId: "forbidden" }, { messageId: "forbidden" }],
      },
      {
        // A forbid glob covers deep subpaths too.
        code: 'import d from "@app/db/internal/pool";',
        filename: at("src/ui/page.js"),
        options,
        errors: [{ messageId: "forbidden" }],
      },
      {
        code: 'export * from "@app/db";\nconst m = import("../adapters/x.js");',
        filename: at("src/ui/page.js"),
        options,
        errors: [{ messageId: "forbidden" }, { messageId: "forbidden" }],
      },
    ],
  });
});

describe("glossary/terms", () => {
  const terms = [{ terms: [{ banned: "stor(y|ies)", use: "ticket" }] }];
  tester.run("terms", glossaryTerms, {
    valid: [
      // Code, not copy: identifiers, comments, imports, object keys, code spans, class names.
      { code: "const stories = night.stories; // each story", options: terms },
      { code: 'import s from "./story.js";', options: terms },
      { code: 'const o = { "stories": 1 };', options: terms },
      { code: 'const d = "Returns `stories` in order";', options: terms },
      { code: 'const e = <div className="story" />;', options: terms },
      { code: 'const h = "history and storage";', options: terms },
      { code: 'const n = "3 stories";', options: [{ terms: [] }] },
      // Part of a name (route, path, id, class), a compared id, a log line (AI-689).
      { code: 'const r = "/api/story-list/story/x.story.json items-story";', options: terms },
      { code: 'if (s.id === "story") f(); switch (k) { case "story": break; }', options: terms },
      { code: 'log("INFO", "story opened"); console.log(`story ${x}`);', options: terms },
      { code: "const key = `story:${id}`;", options: terms },
      {
        code: 'console.log(JSON.stringify({ message: "story read", n: f("story x") }));',
        options: terms,
      },
      { code: 'describe("story service", () => {});', options: terms },
      { code: 'const k = ["story", id]; const h = "/p/x/settings#story";', options: terms },
      { code: 'const s = { id: "story", kind: "story", title: "Ticket" };', options: terms },
      { code: 'function f() { return "story"; } const g = () => "story";', options: terms },
      { code: 'const c = <div className={on ? "story" : "x"} />;', options: terms },
      { code: 'log(e ? "ERROR" : "INFO", e ? "story failed" : "story empty");', options: terms },
    ],
    invalid: [
      { code: 'const a = "3 stories";', options: terms, errors: [{ messageId: "synonym" }] },
      { code: "const t = `Each ${x} Story`;", options: terms, errors: [{ messageId: "synonym" }] },
      { code: "const j = <p>One story</p>;", options: terms, errors: [{ messageId: "synonym" }] },
      { code: 'const t = { title: "Story" };', options: terms, errors: [{ messageId: "synonym" }] },
      { code: 'const z = ["Story."];', options: terms, errors: [{ messageId: "synonym" }] },
      { code: 'throw new Error("no story");', options: terms, errors: [{ messageId: "synonym" }] },
      // One word a reader sees whole: an attribute value or a copy key's value (AI-706).
      {
        code: 'const b = <Badge label="story" />;',
        options: terms,
        errors: [{ messageId: "synonym" }],
      },
      { code: 'const t = { title: "story" };', options: terms, errors: [{ messageId: "synonym" }] },
      {
        code: 'const b = <Badge label={ok ? "story" : "ticket"} title={"story"} />;',
        options: terms,
        errors: [{ messageId: "synonym" }, { messageId: "synonym" }],
      },
      {
        code: "const b = <Badge label={`story`} />; const t = { title: `story` };",
        options: terms,
        errors: [{ messageId: "synonym" }, { messageId: "synonym" }],
      },
      { code: "const m = `story ${id}`;", options: terms, errors: [{ messageId: "synonym" }] },
      {
        code: 'const l = <b aria-label="Open the story" />;',
        options: terms,
        errors: [{ messageId: "synonym", data: { word: "story", use: "ticket" } }],
      },
    ],
  });
});

describe("functionLimits", () => {
  const root = mkdtempSync(join(tmpdir(), "preset-limits-"));
  const lint = async (code, file, options = { functionLimits: true }, eslintOptions = {}) => {
    const eslint = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: strictPreset({ rootDir: root, ...options }),
      ...eslintOptions,
    });
    const [result] = await eslint.lintText(code, { filePath: join(root, file) });
    return result.messages.map((m) => `${m.ruleId}: ${m.message}`);
  };
  // `_`-named parameters: unused ones would add no-unused-vars findings.
  const params = (n) => Array.from({ length: n }, (_, i) => `_p${i}`).join(", ");
  const branches = (n) => Array.from({ length: n }, (_, i) => `  if (_p0 === ${i}) return ${i};`);
  const lines = (n) => Array.from({ length: n }, (_, i) => `  const v${i} = ${i}; void v${i};`);
  const fn = (name, n, body) => `export function ${name}(${params(n)}) {\n${body.join("\n")}\n}\n`;

  it("passes a function at every limit", async () => {
    expect(await lint(fn("ok", 5, branches(14)), "src/a.js")).toEqual([]);
    expect(await lint(fn("ok", 1, lines(98)), "src/a.js")).toEqual([]);
  });

  it("fails a non-test function over a limit, naming it and the limit", async () => {
    expect(await lint(fn("tangled", 1, branches(15)), "src/a.js")).toEqual([
      "complexity: Function 'tangled' has a complexity of 16. Maximum allowed is 15.",
    ]);
    expect(await lint(fn("wide", 6, []), "src/a.js")).toEqual([
      "max-params: Function 'wide' has too many parameters (6). Maximum allowed is 5.",
    ]);
    expect(await lint(fn("long", 1, lines(100)), "src/a.js")).toEqual([
      "max-lines-per-function: Function 'long' has too many lines (102). Maximum allowed is 100.",
    ]);
  });

  it("skips blank lines and comments when counting lines", async () => {
    const padded = lines(98).flatMap((l) => [l, "", "  // note"]);
    expect(await lint(fn("ok", 1, padded), "src/a.js")).toEqual([]);
  });

  it("takes other limits from an object", async () => {
    expect(await lint(fn("f", 3, []), "src/a.js", { functionLimits: { params: 2 } })).toHaveLength(
      1,
    );
    expect(functionLimitRules({ lines: 50 })["max-lines-per-function"][1].max).toBe(50);
    expect(functionLimitRules(true).complexity[1].max).toBe(15);
  });

  it("leaves tests, and repos that haven't opted in, without limits", async () => {
    const big = fn("big", 6, [...branches(20), ...lines(110)]);
    expect(await lint(big, "src/a.test.js")).toEqual([]);
    expect(await lint(big, "src/a.js", {})).toEqual([]);
  });

  it("passes a suppressed old finding and fails a new one in the same file", async () => {
    const location = join(root, "eslint-suppressions.json");
    writeFileSync(location, JSON.stringify({ "src/old.js": { "max-params": { count: 1 } } }));
    const suppressed = { applySuppressions: true, suppressionsLocation: location };
    const old = fn("old", 6, []);
    expect(await lint(old, "src/old.js", undefined, suppressed)).toEqual([]);
    const added = old + fn("added", 7, []);
    expect(await lint(added, "src/old.js", undefined, suppressed)).toHaveLength(2);
  });
});
