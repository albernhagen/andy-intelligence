# Autonomy

One project setting says how much runs without Andy (AI-776, ADR-0277). It sits at the top of Settings → Automation as three cards, least hands-off first, each saying what runs on its own and what is left for Andy:

| Runs on its own                               | Manual          | Automatic            | Autopilot            |
| --------------------------------------------- | --------------- | -------------------- | -------------------- |
| Refine tickets entering Up next               | on              | on                   | on                   |
| Draft tickets for the next epic (auto-plan)   | on              | on                   | on                   |
| Build Ready tickets (auto-build)              | off             | on                   | on                   |
| Merge clean PRs                               | Andy merges all | Merge when green     | Merge when green     |
| Security bumps and manual updates             | off             | on                   | on                   |
| Recommended choice on routine Needs-you items | off             | off                  | on (Autopilot)       |
| Left for Andy                                 | builds, merges  | every Needs-you item | what needs judgement |

At every level Andy still decides goal changes, spending, secrets and cloud settings, owner-merge files and items with no recommendation. Picking a level writes every switch in one change (Settings → Changes, one Revert). The level is read from the switches, so existing projects show theirs with no migration; a switch changed under **Advanced: single switches** shows "Custom, based on <level>" with Reset. Builds stays the project's pause: with Builds off nothing builds at any level, and turning Builds on never starts auto-build; the project reads Custom until the level is picked again. Reset names each switch it changes ("Merge mode: Low risk → Merge when green"). New projects start on Autopilot. Level names live only in `AUTONOMY_TEXT` (`packages/domain/src/autonomy.ts`).

**How to use:** Settings → Automation → Autonomy; MCP `get_project_settings` (`autonomy`: `level`, `basedOn`, `differs`, `label`) and `set_setting` `autonomy` (refuses a level that loosens merge mode: pick it on the page).
