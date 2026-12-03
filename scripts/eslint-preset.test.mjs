// layers/boundaries in the shared preset (AI-497): a file gets every layer it matches.
import { RuleTester } from "eslint";
import { describe, it } from "vitest";
import { layerBoundaries } from "../eslint.preset.js";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { ecmaVersion: 2023, sourceType: "module" } });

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
