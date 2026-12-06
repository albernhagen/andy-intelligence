import { readFile } from "node:fs/promises";
import { URL } from "node:url";
import { build } from "esbuild";
import { externalizeNpm } from "./externals.mjs";

// Bundle our TS workspace packages (@andy/*); leave npm deps external —
// they're installed in the runtime image via `pnpm deploy`, so each must be ours (AI-571).
const { dependencies } = JSON.parse(await readFile(new URL("./package.json", import.meta.url)));

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: "dist/main.js",
  sourcemap: true,
  plugins: [externalizeNpm(dependencies)],
});
