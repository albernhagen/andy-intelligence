// The shared preset's own rules: layers/boundaries (AI-497): a file gets every layer it matches;
// glossary/terms (AI-635): user-facing strings use the glossary's term, not a synonym.
import { RuleTester } from "eslint";
import { describe, it } from "vitest";
import { glossaryTerms, layerBoundaries } from "../eslint.preset.js";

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
