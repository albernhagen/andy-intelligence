# 2026-12-11: Remove night launch, the epic merge mode and plan approval (AI-769)

- Removed: Plan the night, the night launch store, night merges into `epic/<KEY>`, the morning report, MCP `launch_night` / `night_status` / `stop_night`; the `epic` merge mode; ticket plan approval, the `plan` step, `approve_plan` / `reject_plan` and the plan-decision route (ADR-0285).
- Checked first over MCP: projects AI and MEDI both had plan approval `none` and merge mode `all-clean`.
- A stored `epic` merge mode reads as Manual; a stored `planApproval` is ignored. Old night and plan Needs-you causes stay readable; old plan flags offer Start build.
- A build that needs a new package now stops and lists it in Needs-you; Andy adds it in his own PR. The executor's `deps` job is dormant; AI-796 removes it.
- AI-129 (first overnight run) cancelled.
