import { createServer, defineConfig, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "node:http";

type FetchApp = { fetch(request: Request): Response | Promise<Response> };

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const ALIAS = { "@": fileURLToPath(new URL("../src", import.meta.url)) };

/**
 * Server for the Playwright screenshot checks only: e2e/index.html (no Firebase) plus the real
 * API over seeded fakes on `/api/*`, in the same process. The dev server locally; in CI a build
 * (to `dist/e2e/`, never deployed) served by `vite preview` (AI-554).
 */
export default defineConfig({
  root: ROOT,
  plugins: [react(), tailwindcss(), fakeApi()],
  resolve: { alias: ALIAS },
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  build: { outDir: fileURLToPath(new URL("../dist/e2e", import.meta.url)), emptyOutDir: true },
});

type LoadModule = (url: string) => Promise<Record<string, unknown>>;

function fakeApi(): Plugin {
  return {
    name: "fake-api",
    configureServer(server) {
      server.middlewares.use(apiMiddleware((url) => server.ssrLoadModule(url)));
    },
    // The preview server has no module loader of its own: a middleware-only Vite server loads the
    // fake API's TypeScript sources, as the dev server does.
    async configurePreviewServer(server) {
      const loader = await createServer({
        configFile: false,
        root: ROOT,
        resolve: { alias: ALIAS },
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: "custom",
      });
      server.httpServer.once("close", () => void loader.close());
      server.middlewares.use(apiMiddleware((url) => loader.ssrLoadModule(url)));
    },
  };
}

function apiMiddleware(load: LoadModule): Connect.NextHandleFunction {
  let app: Promise<FetchApp> | undefined;
  return (req, res, next) => {
    if (!req.url?.startsWith("/api/")) return next();
    // Loaded through Vite so the workspace packages' TypeScript sources just work.
    app ??= load("/fake-api.ts").then((m) =>
      (m as unknown as { createFakeApp(): Promise<FetchApp> }).createFakeApp(),
    );
    void (async () => {
      const response = await (await app).fetch(await toRequest(req));
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await response.arrayBuffer()));
    })().catch(next);
  };
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers))
    if (typeof value === "string") headers.set(key, value);
  const chunks: Buffer[] = [];
  if (req.method !== "GET" && req.method !== "HEAD") for await (const c of req) chunks.push(c);
  // `!`: fetch reads an undefined method or body as unset; only its types refuse undefined.
  return new Request(new URL(req.url!, "http://127.0.0.1"), {
    method: req.method!,
    headers,
    body: (chunks.length ? Buffer.concat(chunks) : undefined)!,
  });
}
