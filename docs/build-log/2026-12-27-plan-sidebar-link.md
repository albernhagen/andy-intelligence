# 2026-12-27: Plan gets its own sidebar link (AI-1291)

Andy found that the only list of milestones was Board → Plan. Plan is now a sidebar link of its own, between Architecture and Board, at `/p/<id>/milestones` (`/all/milestones`). `/p/<id>/plan` stays the plan change, so the new URL avoids that clash. Old `/board/plan` and `/roadmap` links redirect with their query. Milestone pages mark Plan current. The phone's bottom bar and the palette show the same six links.
