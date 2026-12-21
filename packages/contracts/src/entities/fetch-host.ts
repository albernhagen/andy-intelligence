import { z } from "zod";

/**
 * Hosts a task or chat turn may fetch (AI-412, AI-415): only public names Andy wrote down himself.
 * The brief draft that read them from Andy's text was removed (AI-960); old runs keep `fetchHosts`.
 */

/** Hosts one run may fetch, first ones first (ADR-0028); past it, the rest aren't opened. */
export const FETCH_HOSTS_MAX = 50;

const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const INTERNAL = /\.(internal|local|localhost|localdomain|lan|home\.arpa|intranet|corp)$/;
export const FetchHost = z
  .string()
  .max(253)
  .regex(HOST)
  .refine((h) => !INTERNAL.test(h), "internal host");

/** Spread into `Run`: a chat or agent task's fetchable hosts; empty for most steps. */
export const runFetchHostFields = {
  fetchHosts: z.array(FetchHost).max(FETCH_HOSTS_MAX).default([]),
};
