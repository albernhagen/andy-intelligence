# 2026-12-31: Workflow edits that add no access merge without Andy (AI-1434)

- Trial of the reviews started from `main`: on commits both kinds reviewed, security agreed 37 of 37 and adversarial 26 of 37. The findings that differed looked real. Two reviews of each push used up the 60 starts a day by 06:00 UTC.
- Hand merges in 14 days: 194. Workflows that hold no secret: 0 of them. Edits that add no access: 18 by a text search. Andy chose the second rule and accepted that a changed script could leak the model token.
- Built narrower than the search: a changed job that holds an identity token still waits, because the token in `publish` pushes to managed repos. 10 of the 18 would have merged.
- Split off as AI-1500: make `main`'s reviews the required ones, here and in managed repos, and remove the old review workflows.
