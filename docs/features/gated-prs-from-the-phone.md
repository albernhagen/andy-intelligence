# Gated PRs from the phone

While a ticket's pull request is open, the ticket page shows "PR #N waits for you" with an **Open PR #N** link (AI-375; "Open in GitHub" before) (a 44 px target on a phone). It opens the PR on github.com, which iOS hands to the GitHub app when installed, so Andy reviews and merges there as himself (AI-194: M7.15: Gated PRs from the phone; ADR-0115 Q5, option a).

**How it works:** the web ticket page builds the link from the PR recorded on the ticket and shows it only when it is a `https://github.com/<owner>/<repo>/pull/<n>` link in one of the project's repos. It is a plain link: the app never merges and holds no new write path.

**How to use:** open a ticket whose PR is open; tap **Open PR #N**.
