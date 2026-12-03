import { describe, expect, it } from "vitest";
import { parsePaths, playwrightDirs, scopeOutput, skipReason, underAny } from "./e2e-scope.mjs";

describe("playwrightDirs", () => {
  it("finds each config's folder, root as '.', skipping node_modules", () => {
    expect(
      playwrightDirs([
        "apps/web/playwright.config.ts",
        "playwright.config.mjs",
        "node_modules/x/playwright.config.js",
        "apps/web/src/main.ts",
        "apps/web/playwright.config.ts.bak",
      ]),
    ).toEqual([".", "apps/web"]);
  });

  it("returns nothing for a repo without a config", () => {
    expect(playwrightDirs(["src/main.ts", ""])).toEqual([]);
  });
});

describe("parsePaths", () => {
  it("drops comments, blanks, ./ and trailing slashes", () => {
    expect(parsePaths("# web app\napps/web/\n\n./packages/ui # shared\n.\n")).toEqual([
      "apps/web",
      "packages/ui",
    ]);
  });
});

describe("underAny", () => {
  it("matches a path or what's under it, not a prefix of a name", () => {
    expect(underAny("apps/web/src/a.ts", ["apps/web"])).toBe(true);
    expect(underAny("apps/web", ["apps/web"])).toBe(true);
    expect(underAny("apps/webhooks/a.ts", ["apps/web"])).toBe(false);
  });
});

describe("skipReason", () => {
  const paths = ["apps/web"];

  it("runs when no paths are set", () => {
    expect(skipReason(["docs/a.md"], [])).toBeNull();
  });

  it("runs on an empty change", () => {
    expect(skipReason(["", " "], paths)).toBeNull();
  });

  it("runs when a change touches the web-app paths", () => {
    expect(skipReason(["docs/a.md", "apps/web/src/x.tsx"], paths)).toBeNull();
  });

  it("runs on a change to its own gate or a shared install input", () => {
    expect(skipReason([".github/e2e-paths"], paths)).toBeNull();
    expect(skipReason([".github/workflows/e2e.yml"], paths)).toBeNull();
    expect(skipReason(["pnpm-lock.yaml"], paths)).toBeNull();
  });

  it("runs on a change to the suite itself: a config, a spec or a config's folder", () => {
    expect(skipReason(["playwright.config.ts"], paths, ["."])).toBeNull();
    expect(skipReason(["e2e/login.spec.ts"], paths, ["."])).toBeNull();
    expect(skipReason(["tests/e2e/fixtures.ts"], paths, ["tests/e2e"])).toBeNull();
    expect(skipReason(["src/login.test.ts"], paths, ["."])).toBeNull();
    expect(skipReason(["e2e/fixtures.ts"], paths, ["."])).toBeNull();
    expect(skipReason(["apps/api/src/a.ts"], paths, ["."])).toMatch(/web-app paths/);
  });

  it("skips a change outside the web-app paths, naming why", () => {
    expect(skipReason(["apps/api/src/a.ts"], paths)).toMatch(/web-app paths/);
  });
});

describe("scopeOutput", () => {
  const io = (over = {}) => ({
    files: () => ["apps/web/playwright.config.ts"],
    pathsText: () => "apps/web\n",
    changed: () => ["apps/api/a.ts"],
    ...over,
  });

  it("passes without running when there is no Playwright config", () => {
    expect(scopeOutput("HEAD^1", io({ files: () => ["src/a.ts"] }))).toBe(
      "run=false\nreason=no Playwright config in this repo",
    );
  });

  it("fails when the PR removes the Playwright config", () => {
    const removed = io({ files: () => ["src/a.ts"], changed: () => ["playwright.config.ts"] });
    expect(scopeOutput("HEAD^1", removed)).toMatch(
      /^run=false\nfail=.*removes the repo's Playwright config/,
    );
    expect(scopeOutput("", removed)).toMatch(/no Playwright config in this repo/);
  });

  it("skips outside the paths and lists the config folders", () => {
    expect(scopeOutput("HEAD^1", io())).toBe(
      "run=false\nreason=no changed file is under the web-app paths in .github/e2e-paths\ndir=apps/web",
    );
  });

  it("runs when a spec outside the paths changes", () => {
    const rootSuite = io({
      files: () => ["playwright.config.ts"],
      changed: () => ["e2e/a.spec.ts"],
    });
    expect(scopeOutput("HEAD^1", rootSuite)).toBe("run=true\ndir=.");
  });

  it("always runs on a push (no base ref)", () => {
    expect(scopeOutput("", io())).toBe("run=true\ndir=apps/web");
  });

  it("runs when the paths file is missing", () => {
    expect(scopeOutput("HEAD^1", io({ pathsText: () => null }))).toBe("run=true\ndir=apps/web");
  });

  it("runs when the change or the paths file can't be read", () => {
    const boom = () => {
      throw new Error("no git");
    };
    expect(scopeOutput("HEAD^1", io({ changed: boom }))).toBe("run=true\ndir=apps/web");
    expect(scopeOutput("HEAD^1", io({ pathsText: boom }))).toBe("run=true\ndir=apps/web");
  });

  it("runs at the root when the files can't be listed", () => {
    const boom = () => {
      throw new Error("no git");
    };
    expect(scopeOutput("HEAD^1", io({ files: boom }))).toBe("run=true\ndir=.");
  });
});
