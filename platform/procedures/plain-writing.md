# Plain writing

How every agent writes anything a person reads: PR descriptions, commit messages, tickets, review findings, chat replies, emails, UI copy and docs (AI-686). The reader is a staff engineer who knows software but not this project's vocabulary. andy-intelligence copies this file into every managed repo as `docs/plain-writing.md`; its own prompts carry the short form (`PLAIN_WRITING_RULE` in `packages/domain/src/plain-writing.ts`). Each project's glossary, if it has one, names the terms that need explaining.

## The rules

1. **Lead with the point.** First sentence: what changed, what is wrong, or what you need. Background after, only if it changes what the reader does.
2. **Big picture before detail.** A ticket, a question or a request for the owner's attention opens with one or two plain sentences for someone who didn't write the code: what part of the product it is about and what a user would notice, then what it changes in the architecture (which component, stored data or flow, or "no architecture change"). Files, functions, fields and error text come after (AI-951).
3. **Plain words.** Use the word you would say out loud to a colleague. "Use", not "leverage"; "fix", not "remediate"; "check", not "validate the correctness of".
4. **Explain each internal term once.** The first time a sentence uses a project term (a glossary word, a component, a setting, an ADR or ticket ID), add a few plain words: "the platform files (the workflow and config files the platform copies into every managed repo)". If a plain phrase says it as well, use the phrase instead of the term. A ticket key always gets its few words, never a bare key: "AI-735 (open the PR from the agent's patch when the sandbox refuses a file)". An option or recommendation must make sense on its own: "Leave the patch-to-PR path to AI-735", not "Leave it to AI-735" (AI-1037).
5. **Say it once.** No summary of what you just said, no "In summary", no restating the title in the first line, no list that repeats the paragraph above it.
6. **Specific over general.** Numbers, names, file paths and the actual error, not "various improvements", "several issues" or "enhanced robustness".
7. **Short sentences, normal punctuation.** One idea per sentence. Commas and full stops; no em-dash chains, no arrow chains ("A → B → C") in prose, no semicolon stacks.
8. **No performance.** Don't praise the change, the reader or yourself; don't announce what you are about to say; don't hedge every claim.

## Banned

| Kind                    | Examples                                                                                                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hype and filler words   | seamless(ly), robust, comprehensive, leverage, utilize, streamline, enhance, empower, elevate, holistic, cutting-edge, game-changer, delve, crucial, pivotal, ensure (when "make sure" or nothing will do), significantly (without a number), effortlessly |
| Throat-clearing         | "This PR introduces…", "It's worth noting that", "In order to", "As mentioned above", "Let's dive in", "I hope this helps", "Great question"                                                                                                               |
| Closing summaries       | "In summary", "Overall, this change…", "This ensures that…" after the change was already described                                                                                                                                                         |
| Bare IDs and code names | "per ADR-0217", "AI-635 handles it", `stories` for tickets: write `ID: title` and say what it means                                                                                                                                                        |
| Decoration              | emoji in prose, bold on every other phrase, headings over one-line sections                                                                                                                                                                                |

## Before and after

| Before                                                                                                                          | After                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| This PR introduces a comprehensive enhancement to the baseline drift detection, ensuring robust parity across managed projects. | Managed repos now get a ticket when one of their platform-owned workflow files differs from ours. Before, nobody noticed. |
| Leverages the catch-up mechanism (ADR-0204) to seamlessly propagate the change.                                                 | Existing repos get a "Catch up" ticket that tells their agent to copy the new section; new repos get it on day one.       |
| Refactored the executor publish step — improving maintainability — and fixed several edge cases.                                | Split `publish` into two functions so the cap logic has one copy. Fixed: an empty release note no longer fails the check. |
| In summary, this change ensures that users will have a significantly better experience.                                         | (Delete it.)                                                                                                              |

## Checklist before you post

- Would a staff engineer outside this project understand every noun? If not, explain it or replace it.
- Is the first sentence the point?
- Does a ticket, question or ask say what it changes for the product and the architecture before any file or function name?
- Did you delete every sentence that only restates another?
- Any word from the Banned table? Replace it.
