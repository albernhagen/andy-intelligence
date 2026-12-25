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

/** A version check's result: whether a newer deploy is live, and when the last check finished. */
export type VersionCheck = { live: boolean; checkedAt: number };

/**
 * AI-705: `live` is true once the deployed version differs from the one this tab first saw, so a
 * tab opened before a deploy offers a reload instead of showing the old app (Andy, Dec 9: a stale
 * tab hid Apply settings). The first version read is this tab's; reads that fail are skipped.
 */
export function useNewVersionCheck(fetcher?: typeof fetch): VersionCheck {
  const first = useRef<string | null>(null);
  const { data, dataUpdatedAt } = useQuery({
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
  return {
    live: Boolean(data && first.current && data !== first.current),
    checkedAt: dataUpdatedAt,
  };
}

const reloadPage = () => window.location.reload();

/**
 * AI-1236: an installed phone app is resumed, not reopened, so it can show a days-old page. When
 * it comes back to the foreground it reloads itself if a newer deploy is already known, or if the
 * first version check that finishes after the return finds one (TanStack checks on focus). Later
 * checks, a stay in front, or a field holding text leave it to the Reload banner.
 */
export function useReloadOnReturn(
  { live, checkedAt }: VersionCheck,
  doc: Document = document,
  reload: () => void = reloadPage,
): void {
  const returnedAt = useRef<number | null>(null);
  useEffect(() => {
    const onChange = () => {
      returnedAt.current = null;
      if (doc.visibilityState !== "visible") return;
      if (live) reloadIfSafe(doc, reload);
      else returnedAt.current = Date.now();
    };
    doc.addEventListener("visibilitychange", onChange);
    return () => doc.removeEventListener("visibilitychange", onChange);
  }, [doc, live, reload]);
  useEffect(() => {
    const at = returnedAt.current;
    if (at === null || checkedAt < at) return;
    returnedAt.current = null;
    if (live) reloadIfSafe(doc, reload);
  }, [live, checkedAt, reload, doc]);
}

function reloadIfSafe(doc: Document, reload: () => void) {
  if (!hasUnsavedInput(doc)) reload();
}

/**
 * Whether any field on the page holds text that a reload would lose: a non-empty text input or
 * text area (controlled React fields keep `defaultValue` in step with `value`, so any text counts),
 * or a non-empty editable element (AI-1236).
 */
export function hasUnsavedInput(doc: Document): boolean {
  for (const el of doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input, textarea",
  )) {
    if (el.type === "hidden" || el.type === "checkbox" || el.type === "radio") continue;
    if (el.value.trim() !== "") return true;
  }
  for (const el of doc.querySelectorAll<HTMLElement>(
    "[contenteditable]:not([contenteditable='false'])",
  )) {
    if (el.textContent.trim() !== "") return true;
  }
  return false;
}
