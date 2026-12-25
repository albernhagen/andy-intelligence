import type { FileLeases } from "@andy/domain";
import type { Services } from "../services";

// Split from webhooks.ts (AI-1232: max-lines): the webhook's file leases and the wake after one.

/** The webhook's file leases and the build queue wake that follows a freed lease. */
export interface LeaseDeps {
  /** File leases a merged or closed PR releases (ADR-0307); an open PR's narrow (AI-1168). */
  fileLeases?: Pick<FileLeases, "release" | "narrow"> | null;
  /**
   * AI-1232: wakes a project's build queue after the gate releases or the touches check narrows
   * a lease, so a Ready ticket that waited on those files starts now. Off when unset.
   */
  wakeBuildQueue?: ((projectId: string) => Promise<unknown>) | null;
}

export function leaseDeps(s: Pick<Services, "fileLeases" | "wakeSoon">): LeaseDeps {
  return { fileLeases: s.fileLeases, wakeBuildQueue: s.wakeSoon };
}
