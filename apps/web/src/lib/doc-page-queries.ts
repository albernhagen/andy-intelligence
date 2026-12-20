import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SectionId, SectionPage } from "@andy/contracts";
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

/**
 * Section edits in place (AI-740): save as a pending change, discard it, send all as one docs PR.
 * MCP `edit_section`, `discard_section_change` and `send_section_changes` reach the same. Each
 * refreshes the page's sections, which carry the pending changes and the docs PR.
 */
export function useSectionChanges(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const onSuccess = () => queryClient.invalidateQueries({ queryKey: ["sections", projectId] });
  const save = useMutation({
    mutationFn: async ({ sectionId, markdown }: { sectionId: SectionId; markdown: string }) =>
      unwrap(
        await api.PUT("/api/projects/{projectId}/section-changes/{sectionId}", {
          params: { path: { projectId, sectionId } },
          body: { markdown },
        }),
      ),
    onSuccess,
  });
  const discard = useMutation({
    mutationFn: async (sectionId: SectionId) =>
      unwrap(
        await api.DELETE("/api/projects/{projectId}/section-changes/{sectionId}", {
          params: { path: { projectId, sectionId } },
        }),
      ),
    onSuccess,
  });
  const send = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/section-changes/send", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess,
  });
  return { save, discard, send };
}

/**
 * The first fill (AI-741): Andy starts the agent task that drafts every empty section; MCP
 * `start_first_fill` reaches the same. Refreshes the pages, which carry the task's state.
 */
export function useStartFirstFill(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/first-fill", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sections", projectId] }),
  });
}
