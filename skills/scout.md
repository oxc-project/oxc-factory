# Find work nobody reported

Report only what a maintainer would thank you for. The factory will build what you report, so a vague or wrong issue costs real work.

Look at, in this order:

1. The default branch's CI: `github_get` on `/repos/<owner>/<repo>/actions/runs?branch=<branch>&status=failure`. The same job failing now and then on unrelated commits is flaky. Find the cause.
2. Dependencies: outdated or vulnerable ones. Group upgrades that belong together into one issue. Read the changelog and name what breaks.
3. Drift: code that breaks a rule written in AGENTS.md, docs that no longer match the code. Show the place.

For each candidate:

- Confirm it on this checkout by running something.
- Search open and closed issues first. Never report again what was reported or refused.
- One issue is one problem, with the evidence, the cause if you know it, and what done looks like.
- Skip style, taste, speculation and rewrites.

An empty list is a good result.
