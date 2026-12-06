import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { externalizeNpm, packageNameOf } from "./externals.mjs";

const dirs = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function bundle(source, dependencies) {
  const dir = await mkdtemp(join(tmpdir(), "externals-"));
  dirs.push(dir);
  const entry = join(dir, "entry.js");
  await writeFile(entry, source);
  return build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [externalizeNpm(dependencies)],
  });
}

describe("packageNameOf", () => {
  it("keeps the scope and drops subpaths", () => {
    expect(packageNameOf("@octokit/auth-app")).toBe("@octokit/auth-app");
    expect(packageNameOf("@hono/node-server/serve-static")).toBe("@hono/node-server");
    expect(packageNameOf("zod/v4")).toBe("zod");
  });
});

describe("externalizeNpm (AI-571)", () => {
  it("keeps declared packages and node builtins external", async () => {
    const out = await bundle(
      'import { z } from "zod/v4"; import fs from "node:fs"; import path from "path"; console.log(z, fs, path);',
      { zod: "^4" },
    );
    expect(out.errors).toEqual([]);
    expect(out.outputFiles[0].text).toContain('from "zod/v4"');
  });

  it("fails the build on a package @andy/api doesn't declare", async () => {
    await expect(
      bundle('import sodium from "libsodium-wrappers"; console.log(sodium);', { zod: "^4" }),
    ).rejects.toThrow(/"libsodium-wrappers" is imported .* isn't a dependency of @andy\/api/);
  });
});

describe("apps/api's own bundle", () => {
  it("imports only packages apps/api declares", async () => {
    const { dependencies } = JSON.parse(
      await readFile(new URL("./package.json", import.meta.url), "utf8"),
    );
    const out = await build({
      entryPoints: [new URL("./src/main.ts", import.meta.url).pathname],
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      write: false,
      logLevel: "silent",
      plugins: [externalizeNpm(dependencies)],
    });
    expect(out.errors).toEqual([]);
  });
});
