# Project registration

A repo needs the GitHub App and belongs to one project; project #1 is this repo (`AI`)

**How it works:** the web app's Add project form reads the repos the GitHub App installation can see, live, from `GET /api/github/repos`. The API creates the project, with a key and name from `suggestProject` unless Andy changes them.

**How to use:** UI picker → Add project (`/projects/new`; `/projects` opens the current project's settings) → pick the repo → Create project; or MCP `list_installed_repos`, then `create_project` (repos; key and name optional with a repo; AI-297, AI-562)

**Add project (AI-562):** one form, no terminal commands before it.

- **Repo picker:** the repos the GitHub App installation can see (`GET /api/github/repos`, read live; **Refresh** re-reads). A repo already in a project is listed but can't be picked. Each shows the limits Add project can check: public, default branch `main`.
- **Name and key fill themselves** from the repo name and stay editable: "andy-intelligence" → Andy Intelligence, `AI`; one word → its first four letters ("medi" → `MEDI`); a taken key gets a digit (`AI2`). Rule: `suggestProject` in `packages/domain/src/project-from-repo.ts`.
- **Repo not listed:** "Create it on GitHub" opens GitHub's new-repo page with the owner (and a typed name) filled in, public; then "install the GitHub App on it" and Refresh. **A repo not listed** lets Andy type `owner/name`; if the App can't see it, the form says so beside the field with the install link.
- **MCP parity:** `list_installed_repos` returns the same list and links; `create_project` with only `repos` uses the repo's suggested key and name.
