# 2026-12-10: One Autonomy setting (AI-776)

Settings → Automation now leads with one **Autonomy** setting (Manual, Automatic, Autopilot) in place of seven separate automation switches, which moved under Advanced (ADR-0277). The level is read from the switches, so no data changed; new projects start on Autopilot (merge mode Merge when green). MCP: `set_autonomy`, and `autonomy` in `get_project_settings`. Next: AI-780 folds the settings tools into one.
