import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { HeaderEndContext } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { ApiContext, createApi } from "@/lib/api";
import { LiveSignalSourceContext } from "@/lib/live";
import { makeQueryClient } from "@/lib/query-client";
import { makeRouter } from "@/router";
import { Toaster } from "@/components/ui/toast";
import { E2E_TOKEN } from "./token";
import { exposeAppIdle } from "./app-idle";
import { fakeLiveSignals } from "./live-signals";
import "./e2e.css";

/**
 * The signed-in app without Firebase: the same router, shell and pages as App.tsx, talking to
 * the fake API that e2e/vite.config.ts serves. Only the screenshot checks load this page.
 */
// Before createApi: openapi-fetch keeps the fetch it finds when the client is made.
const queryClient = makeQueryClient({ defaultOptions: { queries: { retry: false } } });
exposeAppIdle(queryClient);
const api = createApi({ baseUrl: window.location.origin, getToken: async () => E2E_TOKEN });
const signals = fakeLiveSignals();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>
        <LiveSignalSourceContext.Provider value={signals}>
          <HeaderEndContext.Provider
            value={
              <Button variant="ghost" size="sm" className="h-11 sm:h-8">
                Sign out
              </Button>
            }
          >
            <RouterProvider router={makeRouter()} />
          </HeaderEndContext.Provider>
        </LiveSignalSourceContext.Provider>
      </ApiContext.Provider>
    </QueryClientProvider>
    <Toaster />
  </StrictMode>,
);
