import { useQuery } from "@tanstack/react-query";
import type { SectionPage } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";

/**
 * The Product or Architecture page's sections (AI-739), read from the project's repo by AI-738's
 * route; MCP `read_sections` returns the same. Polls slowly: the files change only when a PR
 * merges.
 */
export function useSections(projectId: string, page: SectionPage) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["sections", projectId, page],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/sections/{page}", {
          params: { path: { projectId, page } },
        }),
      ),
  });
}

/**
 * A section's path on GitHub, on the default branch: a folder as a tree, `file.md#heading` as the
 * file with its anchor. Each path segment is encoded.
 */
export function sectionUrl(repo: string, branch: string, path: string): string {
  const hash = path.indexOf("#");
  if (hash < 0) return fileUrl(repo, branch, path);
  return `${fileUrl(repo, branch, path.slice(0, hash))}#${encodeURIComponent(path.slice(hash + 1))}`;
}

/** A file or folder (trailing `/`) on GitHub; a `#` or `?` in a name stays part of the name. */
export function fileUrl(repo: string, branch: string, path: string): string {
  const folder = path.endsWith("/");
  const segments = path.replace(/\/$/, "").split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repo}/${folder ? "tree" : "blob"}/${encodeURIComponent(branch)}/${segments}`;
}
