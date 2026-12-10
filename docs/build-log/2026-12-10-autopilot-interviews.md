# 2026-12-10 — Autopilot accepts complete milestone interviews (AI-758)

AI-758 (epic AI-716) finishes what AI-720 split off: an interview draft with epics and no open required question is accepted by Autopilot after 6 hours (ADR-0269). The storage choice: the accept moves the interview to `Project.autopilotInterview` in the same write that removes it, one per project, so Undo can put it back. A new owner action `accept_interview` lets the accept's own milestone writes run without giving Autopilot `change_milestones`.
