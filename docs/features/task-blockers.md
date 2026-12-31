# Blockers agent tasks report

An agent task (build, fix, sync, verify, refine) can list what in its environment stopped it as **blockers**: a kind and one line each (AI-669, ADR-0241).

| Kind                 | Means                               | Failure cause   |
| -------------------- | ----------------------------------- | --------------- |
| `sandbox_network`    | A host or proxy the sandbox refused | Sandbox blocked |
| `sandbox_path`       | A path kept read-only or denied     | Sandbox blocked |
| `missing_tool`       | A command or runtime not installed  | Setup failed    |
| `missing_credential` | A token, key or sign-in it needed   | Setup failed    |
| `other`              | Anything else                       | Patterns decide |

- **Where:** the agent task page's "Blockers the task reported" section; MCP `get_run` (`blockers`).
- **Cause:** a failed task's cause comes from its blockers before any pattern on its words; the executor's own reason still wins, except its "finished without opening a pull request" line: a build that opened no PR and reported a blocker with a cause fails on that blocker (AI-1323: a build the sandbox kept from github.com is Sandbox blocked, not Result rejected). A blocker alone never says the platform is at fault.
- **Grouping:** when builds of two different tickets in a project fail on the same sandbox or missing-tool blocker, one "Fix platform: …" ticket is filed and both tickets wait on it (at most 1 such fix per project per day), instead of one Needs-you row each. The fix ticket shows in Needs-you with **Start fix build**: start it if the platform really blocks the work, or cancel it: in a project that auto-builds the tickets then start again once (AI-1460), and one that can't comes back to you, as does one the sandbox blocked (AI-1464).
- **Refused edits (AI-965):** separate from blockers, a build's report lists the checkout paths the task runner's permission profile refused an edit on (`deniedEdits`, from the runner's own record, never the agent's words). A build that opened no PR after such a refusal fails as Sandbox blocked, the platform's fault ("Sandbox path: the sandbox refused edits to AGENTS.md"): it isn't retried, it waits on a "Fix platform: …" ticket (the same one for every ticket refused on the same paths), and its build restarts when that fix is Done.

**How it works:** an agent task lists its blockers in its result. The API stores them on the task, picks the failure cause from them, and files one platform fix ticket when two tickets fail on the same blocker.

**How to use:** Automatic. Open a failed task to see its blockers; a grouped one shows "Waiting on platform fix AI-N" on each ticket.
