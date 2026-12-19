import { z } from "zod";
import { Id, Timestamp } from "./common";
import { RUN_TOUCHES_MAX } from "./in-flight";

/**
 * File leases (AI-847, ADR-0307). A ticket whose build starts holds a lease on the paths in its
 * `touches` until its PR merges or closes, or its build task fails. One record per project;
 * `version` makes each write a compare-and-set, so two schedulers can't both take overlapping
 * leases. The overlap rule is the dispatcher's (ADR-0080, `overlaps` in @andy/domain).
 */

/** Leases a project holds at most (ADR-0028); past it a new lease is refused, which only delays. */
export const FILE_LEASES_MAX = 50;

export const FileLease = z.object({
  ticketId: Id,
  ticketKey: z.string().min(1).max(40),
  /** The run's `touches` at start. Empty: the whole repo (ADR-0080: unknown overlaps everything). */
  paths: z.array(z.string().max(300)).max(RUN_TOUCHES_MAX),
  /** When it was taken: a lease older than `FILE_LEASE_MAX_AGE_MS` has expired. */
  takenAt: Timestamp,
});
export type FileLease = z.infer<typeof FileLease>;

export const FileLeaseState = z.object({
  projectId: Id,
  leases: z.array(FileLease).max(FILE_LEASES_MAX),
  /** Bumped by every write; 0 for a project with nothing stored. */
  version: z.number().int().nonnegative(),
});
export type FileLeaseState = z.infer<typeof FileLeaseState>;

/** The empty record of a project nothing is stored for. */
export const emptyFileLeases = (projectId: string): FileLeaseState => ({
  projectId,
  leases: [],
  version: 0,
});
