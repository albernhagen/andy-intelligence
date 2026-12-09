import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";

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
