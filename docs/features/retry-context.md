# Retries learn from the failed attempt

A build, refine or plan task that starts after the same step failed on its ticket gets a `<previous-attempt>` block at the end of its prompt: the cause and its evidence line, the error, the summary, the blockers it reported and, for a build, up to 5 failed checks' output (AI-673). Each text is capped (2,000 characters; the error 1,000) and says when it was cut. The prompt marks the block as untrusted data and says what to do differently for its cause; the procedures say the same.

**How to use:** Automatic, for the automatic retry and for Andy's **Start** after a failure alike.
