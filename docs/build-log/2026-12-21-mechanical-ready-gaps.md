# 2026-12-21: Mechanical Ready gaps stay out of the inbox (AI-1045)

**What:** Andy's inbox held 5 "not ready" tickets (AI-878..881, AI-883), each missing one acceptance criterion in EARS form. Refine had proposed criteria but changed them only when every proposal was in EARS form, and Autopilot's repair refine waited on the shared 10-a-day cap. Andy (Dec 20): nothing mechanical should reach him.

**Change (ADR-0382):** refine swaps each non-EARS criterion for its EARS proposal one for one and fills a missing size reason when it judges the same size. Autopilot's repair refine has its own cap (40 a project a day) and two tries per ticket; Do all on the not-ready group skips both limits. The inbox detail pane is sticky beside the list and opens at its top on every pick.
