# Tasks see their real limits

Every agent task's prompt ends with its turn cap and time limit, read from the task itself when the executor starts it: for example "stops after 150 turns or 55 minutes" for a build (AI-674). The line says to use what the work needs and leave room for the result. The procedures point to it instead of saying "turns are capped"; verify, which has no clock, checks its key criteria first instead of stopping at a set minute. The time limits copy the executor's agent step timeouts, and a test keeps the two in step.

**How it works:** when the executor starts an agent task, the domain code adds a limits line to the end of its prompt. It reads the task's turn cap and its step's time limit, copied from the executor workflow.

**How to use:** Automatic for every agent task, in every project.
