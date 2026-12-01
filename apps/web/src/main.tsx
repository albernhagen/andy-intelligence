import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { OAuthConsent } from "./OAuthConsent";
import { Toaster } from "./components/ui/toast";
import { registerServiceWorker } from "./lib/service-worker";
import { makeQueryClient } from "./lib/query-client";
import { applyTheme, loadTheme } from "./lib/theme";
import "./index.css";

// The remembered theme (ADR-0151) before the first render.
applyTheme(loadTheme());

const queryClient = makeQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      {window.location.pathname === "/oauth/consent" ? <OAuthConsent /> : <App />}
    </QueryClientProvider>
    <Toaster />
  </StrictMode>,
);

window.addEventListener("load", () => void registerServiceWorker());
