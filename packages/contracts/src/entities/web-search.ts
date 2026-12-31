import { z } from "zod";

/**
 * Web search for refine and spike tasks (AI-1472, ADR-0743): search only, at most `perTask`
 * searches, each query recorded on the run, and what refine found kept on the ticket for its
 * build. Every other step stays offline.
 */
export const WEB_SEARCH_LIMITS = {
  /** WebSearch calls one task may make. The executor refuses a cap over 10. */
  perTask: 5,
  /** Calls listed per run (the executor sends as many), and one query's length with its cut note. */
  recorded: 20,
  query: 560,
  /** Findings kept on a ticket. */
  findings: 10,
  claim: 500,
  url: 500,
} as const;
const L = WEB_SEARCH_LIMITS;

/** One fact found on the web and the page it came from. Untrusted: a model wrote it from web text. */
export const WebFinding = z.strictObject({
  claim: z.string().trim().min(1).max(L.claim),
  url: z.url({ protocol: /^https$/ }).max(L.url),
});
export type WebFinding = z.infer<typeof WebFinding>;

/** `Ticket.webFindings`. */
export const WebFindings = z.array(WebFinding).max(L.findings);

/** A result's `webFindings`, read leniently: an entry that doesn't parse is dropped. */
export function webFindingsOf(value: unknown): WebFinding[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, L.findings * 2)
    .flatMap((v) => {
      const parsed = WebFinding.safeParse(v);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, L.findings);
}

/** One WebSearch call. Its query is text a model wrote. */
const WebSearchCall = z.object({
  query: z.string().max(L.query),
  /** True: refused at the cap, so nothing was sent. */
  refused: z.boolean(),
  /** Searches the provider ran for this one call (it may reword and repeat); null: unknown. */
  searches: z.number().int().nonnegative().nullable(),
});

/** The searches a task made, from its own log. `omitted`: calls past the limit, not listed. */
export const WebSearches = z.object({
  calls: z.array(WebSearchCall).max(L.recorded),
  omitted: z.number().int().nonnegative(),
});
export type WebSearches = z.infer<typeof WebSearches>;

/** A report's `webSearches`; null when it doesn't parse: not recorded, never a rejected report. */
export function webSearchesOf(value: unknown): WebSearches | null {
  const parsed = WebSearches.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A run's web search fields. */
export const runWebSearchFields = {
  /** WebSearch calls the task was allowed, set when it starts; null: it has no web search. */
  webSearchCap: z.number().int().positive().nullable().default(null),
  /** The calls it made. Null while it runs, and when no log came back. */
  webSearches: WebSearches.nullable().default(null),
};
