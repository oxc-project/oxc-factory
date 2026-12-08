# review

Reviews a repository's pull requests, and merges the ones it approves when it may. When a pull request is opened, reopened, marked ready for review, or pushed to:

1. It re-reads the pull request. It stops if the pull request is closed, a draft, labeled `review: skip`, bump-deps' own, or not into the default branch.
2. It checks out exactly the commit it read, and reads the skill, [`.agents/skills/review/SKILL.md`](../../.agents/skills/review/SKILL.md), from the base commit through the GitHub API, so a pull request cannot change what its reviewer is told, even from code that runs in the sandbox. Without one, the run fails.
3. The agent reviews the change. It returns a verdict (approve, request changes, or comment), a summary, findings on specific lines, and the checks it ran. An approval with a blocking finding counts as a request for changes.
4. It decides whether to merge, from the files that commit changes against the base commit, then posts a GitHub review on that commit, with the decision in it, with findings as inline comments where the diff shows their lines. On the factory's own pull requests, GitHub allows only a comment.
5. If the factory may merge, it waits up to 30 minutes for the required checks, then squash-merges exactly the reviewed commit. A failing optional check does not stop it. If the base branch requires no status checks, read live from its branch protection and rulesets, it waits instead for every check run and commit status on the reviewed commit to pass, because GitHub would otherwise let it merge with checks pending or failing. A failed check is waited out in case it is re-run, and a commit with no checks yet gets a few minutes for its first one. A push, a close, a retarget to another base branch, a draft or `review: skip` stops it, up to the merge itself, and a push starts a new review. If it said it would merge and could not, it says why on the pull request: a retarget, merge conflicts, a branch that must be brought up to date, a required check or branch rule still unmet after 30 minutes, a check that had not passed when the base branch requires none, checks it cannot read, or GitHub refusing the merge. A retarget before the review is posted makes the review say it will not merge. On a base branch that requires no status checks, auto-merge needs the App's read access to Checks and Commit statuses: without it, the factory never merges and says so.

The factory, not the agent, decides whether to merge. It merges only when all of these hold:

- the review approves;
- the author can push to the repository (checked live), and the branch is in this repository or in the author's own fork; or it is the triage agent's fix, from `factory/triage-<number>`, with only the factory's own commits; or it is a planned task the build agent built from an approved plan board, from `factory/build-<number>-<task id>`, with only the factory's own commits. A pull request from `factory/feature-<number>`, which triage's removed `triage: implement` opened, is never merged by the factory;
- GitHub listed every file it changes (the compare API lists at most 300, and a comparison GitHub cannot make counts as unlisted), so the rules below see them all;
- it changes nothing under `.github/`, `.agents/` or `.vite-hooks/`;
- for a triage fix, it changes no file that runs in CI or at deploy time: `package.json`, `pnpm-*`, `.pnpmfile.*`, `.npmrc`, or any `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, and nothing the repository's [policy](policy.md) at the base commit forbids a triage fix; and that policy lists every path it changes under `auto_merge["triage-fix"]`, none of them a symbolic link. An invalid policy merges no triage fix, and neither does a missing or empty list;
- for a planned task, the same as for a triage fix, with `auto_merge["planned-task"]` in place of `auto_merge["triage-fix"]`; and its task is still on the issue's approved plan board, built by the factory, every path it changes is within the task's `files`, and the board's build status names this pull request as the task's open one, so a pull request built before a re-plan never merges under the new plan. The board is read live from its branch; it and the policy are read again just before the merge. This repository lists nothing under `auto_merge["planned-task"]`, so a person merges every planned task.

On a planned task's pull request, the review agent records its verdict on the reviewed commit for the plan's scheduler, and asks the scheduler to advance the board when the review is posted and when it merges the pull request.

Everything else gets the review and waits for a maintainer. The factory reviews outside contributors' pull requests but never merges them.

A `/review` comment from a maintainer reruns it. Runs queue per pull request, as triage's do, and at most two pull requests are reviewed at once.

## Using it on a repository

1. Commit a skill at `.agents/skills/review/SKILL.md`. [This repository's skill](../../.agents/skills/review/SKILL.md) is an example.
2. Set `REVIEW_REPO` in `apps/factory/cloudflare.config.ts`.
3. Add the [Factory relay workflow](../../.github/workflows/relay.yml), as for triage. It forwards `pull_request_target` events, which run with the repository's secrets even for pull requests from forks, so it never checks out their code.
4. Make the default branch require the checks that must pass before anything merges. Without required checks, the review agent waits for every check on the reviewed commit instead.
