import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

/** How often an open tab asks which version is deployed (AI-705); window focus asks too. */
export const DEPLOY_CHECK_MS = 5 * 60_000;

/**
 * The deployed version, from `/health` (the Cloud Run revision). Null when it can't be read
 * (offline, local dev without the API): a failed read never prompts a reload.
 */
export async function readDeployedVersion(
  fetcher: typeof fetch = (...args) => fetch(...args),
): Promise<string | null> {
  try {
    const res = await fetcher("/health", { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === "string" && body.version !== "" ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * AI-705: true once the deployed version differs from the one this tab first saw, so a tab opened
 * before a deploy offers a reload instead of showing the old app (Andy, Dec 9: a stale tab hid
 * Apply settings). The first version read is this tab's; reads that fail are skipped.
 */
export function useNewVersionLive(fetcher?: typeof fetch): boolean {
  const first = useRef<string | null>(null);
  const { data } = useQuery({
    queryKey: ["deployed-version"],
    queryFn: async () => {
      const version = await readDeployedVersion(fetcher);
      // The first version read is this tab's, whether or not a render saw it.
      if (version && first.current === null) first.current = version;
      return version;
    },
    refetchInterval: DEPLOY_CHECK_MS,
    refetchOnWindowFocus: true,
    staleTime: 60_000,
    retry: false,
  });
  return Boolean(data && first.current && data !== first.current);
}

const reloadPage = () => window.location.reload();

/** How long after the app comes back to the foreground a found deploy still reloads it. */
export const RETURN_WINDOW_MS = 15_000;

/**
 * AI-1236: an installed phone app is resumed, not reopened, so it can show a days-old page. When
 * it comes back to the foreground, the version check runs (TanStack refetches on focus); if that
 * finds a newer deploy within `RETURN_WINDOW_MS`, the app reloads itself. While the app stays in
 * front, or when a field holds text not yet sent, the Reload banner asks instead.
 */
export function useReloadOnReturn(
  live: boolean,
  doc: Document = document,
  reload: () => void = reloadPage,
): void {
  const returnedAt = useRef<number | null>(null);
  useEffect(() => {
    const onChange = () => {
      returnedAt.current = doc.visibilityState === "visible" ? Date.now() : null;
    };
    doc.addEventListener("visibilitychange", onChange);
    return () => doc.removeEventListener("visibilitychange", onChange);
  }, [doc]);
  useEffect(() => {
    const at = returnedAt.current;
    if (live && at !== null && Date.now() - at <= RETURN_WINDOW_MS && !hasUnsavedInput(doc)) {
      reload();
    }
  }, [live, reload, doc]);
}

/**
 * Whether any field on the page holds text that a reload would lose: an input or text area whose
 * value differs from its initial one, or a non-empty editable element (AI-1236).
 */
export function hasUnsavedInput(doc: Document): boolean {
  for (const el of doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input, textarea",
  )) {
    if (el.type === "hidden" || el.type === "checkbox" || el.type === "radio") continue;
    if (el.value !== el.defaultValue) return true;
  }
  for (const el of doc.querySelectorAll<HTMLElement>(
    "[contenteditable]:not([contenteditable='false'])",
  )) {
    if (el.textContent.trim() !== "") return true;
  }
  return false;
}
