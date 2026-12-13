# 2026-12-10: Task eval graders and baseline (AI-701)

**What:** second slice of the task eval set (ADR-0245). A case now passes only when its work is graded good, and each finished run is compared with the last one on the same models and effort levels.

**Changes:** build and fix cases run the project's checks after the agent, with the case's hidden tests copied in from its known-good commit; the grade names the first failed check. Build and refine cases are marked against their criteria by a cheap-tier subscription judge with no tools. A refine must also come back ready and meet the Definition of Ready. A finished run's verdict fails when the pass rate drops more than 10 points or the cost per passed case rises more than 25% (ADR-0282, R-AI-701). Settings → Models → Task evals shows criteria met, the failed check and the verdict.

**Next:** AI-702 the 5 cases, AI-703 runs on a model alias switch.
