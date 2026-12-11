# Packages a build needs

A build can't install npm packages the repo doesn't have. When it needs one, it stops instead of working around it and names the packages in `neededPackages`; the ticket goes to Needs-you with the list ("the build needs packages the repo doesn't have: X. Add them to the repo in a pull request of your own, then start the build again."). AI-386, ADR-0156; since AI-769 (ADR-0285) no plan step installs them first.

**How to use:** add the packages in a PR of your own (the PR's dependency review and lockfile checks run as usual), merge it, then **Start build task** on the ticket (or MCP `build`).

**Not used any more:** the executor's trusted `deps` job (and its AI-773 new-workspace step) stays in `claude-executor.yml` but never runs, because the run context no longer sends packages. AI-796: Remove the dormant executor deps job removes it.
