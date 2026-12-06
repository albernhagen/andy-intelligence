import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { useProjects } from "@/lib/queries";

/**
 * Auto-plan (AI-546): the web starts a sweep after each planning approval and when the inbox or
 * roadmap opens, and lets it run in the background (a milestone's epics draft takes a minute).
 * The API decides what's due and holds the cap; this only avoids asking twice at once, or more
 * than once a minute per project from mounts.
 */

const MOUNT_GAP_MS = 60_000;
const lastMount = new Map<string, number>();

/** On mount: a sweep of each auto-plan project (or just `projectId`), at most once a minute. */
export function useAutoPlanOnMount(projectId?: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const projects = useProjects();
  const ids = (projects.data ?? [])
    .filter((p) => p.autoPlan && !p.paused && (!projectId || p.id === projectId))
    .map((p) => p.id)
    .join(",");
  useEffect(() => {
    if (!ids) return;
    const now = Date.now();
    for (const id of ids.split(",")) {
      if (now - (lastMount.get(id) ?? 0) < MOUNT_GAP_MS) continue;
      lastMount.set(id, now);
      kickAutoPlan(api, queryClient, id);
    }
  }, [api, queryClient, ids]);
}
