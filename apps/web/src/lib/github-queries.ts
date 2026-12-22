import { useQuery } from "@tanstack/react-query";
import { unwrap, useApi } from "./api";
import { useWrite } from "./queries";

/** The GitHub App connection (ADR-0043) and its repos. Split from `queries.ts` (AI-1099). */

/** GitHub App connection and installed repos (ADR-0043). Errors when GitHub isn't configured. */
export function useGitHub() {
  const api = useApi();
  return useQuery({
    queryKey: ["github"],
    queryFn: async () => unwrap(await api.GET("/api/github")),
    retry: false,
  });
}

/**
 * Add project's repo picker (AI-562): repos the GitHub App can see, with their project and
 * suggested name and key. Read when the form opens and on Refresh, never polled.
 */
export function useRepoChoices() {
  const api = useApi();
  return useQuery({
    queryKey: ["github", "repos"],
    queryFn: async () => unwrap(await api.GET("/api/github/repos")),
    retry: false,
  });
}

export function useConnectGitHub() {
  const api = useApi();
  return useWrite(async (code: string) =>
    unwrap(await api.POST("/api/github/connect", { body: { code } })),
  );
}
