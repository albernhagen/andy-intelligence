import { isBuiltin } from "node:module";

/**
 * The bundle keeps npm packages external (the image installs them with `pnpm deploy`), so every
 * one it imports must be a dependency of @andy/api itself: `pnpm deploy --prod` installs nothing
 * a workspace package (@andy/*) declares. A miss used to pass the build and stop the container
 * at start (AI-571); now it fails the build.
 */

/** "@scope/name/sub" → "@scope/name"; "name/sub" → "name". */
export function packageNameOf(path) {
  const parts = path.split("/");
  return path.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** An esbuild plugin: bundle @andy/*, keep the rest external, refuse undeclared packages. */
export function externalizeNpm(dependencies) {
  const declared = new Set(Object.keys(dependencies ?? {}));
  return {
    name: "externalize-npm",
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === "entry-point" || args.path.startsWith("@andy/")) return undefined;
        if (isBuiltin(args.path)) return { path: args.path, external: true };
        const name = packageNameOf(args.path);
        if (declared.has(name)) return { path: args.path, external: true };
        return {
          errors: [
            {
              text: `"${name}" is imported (from ${args.importer}) but isn't a dependency of @andy/api: add it to apps/api/package.json, or the image won't have it`,
            },
          ],
        };
      });
    },
  };
}
