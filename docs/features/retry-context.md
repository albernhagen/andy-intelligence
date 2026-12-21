# Retries learn from the failed attempt

A build, refine or plan task that starts after the same step failed on its ticket is told what went wrong last time and what to do differently (AI-673).

**How it works:** the task's prompt ends with a `<previous-attempt>` block: the cause and its evidence line, the error, the summary, the blockers it reported and, for a build, up to 5 failed checks' output. Each text is capped (2,000 characters; the error 1,000) and says when it was cut. The prompt marks the block as untrusted data and gives advice for its cause; the procedures say the same.

**How to use:** nothing to do: it runs on its own for the automatic retry and for Andy's **Start** after a failure alike.
