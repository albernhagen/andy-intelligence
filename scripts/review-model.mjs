#!/usr/bin/env node
/* global fetch, AbortSignal, console */
// Which model a PR review agent runs on (AI-1420, ADR-0692). The workflow names a Claude family
// (`sonnet`); this asks the control plane which version that is now and prints its full id, because
// the pinned Claude Code would turn the bare name into the newest version it knew when it shipped.
// The answer reaches `claude_args`, so only that family's own id shape is accepted. Any failure
// prints the family name: a review on an older version beats no review. No credential is sent.
//
// Usage: node scripts/review-model.mjs <family>
import { fileURLToPath } from "node:url";

export const CURRENT_MODELS_URL = "https://ai.andybernhagen.com/models/current";
const TIMEOUT_MS = 10_000;

/** @returns {Promise<{ model: string, problem: string | null }>} */
export async function reviewModel(family, fetcher = fetch) {
  if (!/^[a-z]{1,20}$/.test(family)) throw new Error("name a model family, e.g. sonnet");
  const fallback = (problem) => ({ model: family, problem });
  try {
    const res = await fetcher(CURRENT_MODELS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return fallback(`the control plane answered ${res.status}`);
    const id = (await res.json())?.models?.[family];
    return typeof id === "string" && new RegExp(`^claude-${family}-\\d{1,3}(-\\d{1,2})?$`).test(id)
      ? { model: id, problem: null }
      : fallback("the control plane named no version");
  } catch {
    return fallback("the control plane couldn't be read");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { model, problem } = await reviewModel(process.argv[2] ?? "");
  if (problem) {
    console.error(
      `::warning title=agent-review::${problem}; the review runs on "${model}" as Claude Code resolves it.`,
    );
  }
  console.log(model);
}
