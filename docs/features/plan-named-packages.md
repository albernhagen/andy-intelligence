# Packages a build needs

A build can't install npm packages the repo doesn't have, so when it needs one it stops and asks Andy to add it (AI-386, ADR-0156; since AI-769, ADR-0285, no plan step installs them first).

**How it works:** the build agent task stops instead of working around it and reports the packages in `neededPackages`. The control plane moves the ticket to Needs-you with the list ("the build needs packages the repo doesn't have: X. Add them to the repo in a pull request of your own, then start the build again.").

**How to use:** add the packages in a PR of your own (the PR's dependency review and lockfile checks run as usual), merge it, then **Start build task** on the ticket (or MCP `build`).

**Removed:** the executor's trusted `deps` job (and its AI-773 new-workspace step), which installed plan-named packages before the build, was removed in AI-796 after AI-769 left it unused.
