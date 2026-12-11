# Repository policy

A repository can forbid the agents more paths than the factory always does. Commit `.agents/policy.json`:

```json
{
  "bump_deps_forbidden": ["apps/factory/src/"],
  "triage_forbidden": ["deploy/", "**/*.snap"],
  "auto_merge": {
    "bump-deps": [],
    "planned-task": ["README.md", "AGENTS.md", "docs/**/*.md"]
  },
  "auto_merge_except": {
    "planned-task": ["apps/factory/src/review/"]
  },
  "tests_and_build_configs_run_at_deploy": true
}
```

- `bump_deps_forbidden` lists paths that bump-deps may not change. `triage_forbidden` lists paths that the build of a planned task may not change. (The name comes from triage's removed fix path, which it barred too.) So if you list `.agents/skills/` there, the factory does not build skills, which it may otherwise do. bump-deps may not change the paths of either list, because its pull request merges without review. An entry is a path prefix (a directory, with or without its trailing `/`, or a file), or a glob. In a glob, `*` and `?` match within one directory, and a `**` segment matches any number of directories. Matching ignores case. A file or symbolic link written at a parent directory of an entry's literal part (`crates` for `crates/*/src/`) counts as a change to the entry. A symbolic link at a parent of anything the entry could match, up to its first `**` (`crates/oxc`), counts too, because the link can make a new match. A regular file there cannot.
- `auto_merge` lists, for each kind of the factory's own pull request, the paths it may change and still merge without a person. `bump-deps` is for bump-deps' auto-merge. `planned-task` is for the review agent's merge of a task that the build agent built from an approved plan board (the task must also stay within its `files`). Every changed path must be within an entry. A path is within an entry when it matches the entry, or is inside a directory that the entry names. An entry names a directory only when it ends in `/` (so `README.md` allows that file but not `README.md/a.test.ts`). Unlike the lists above, a parent of a match never counts, and a symbolic link never merges without a person. A missing kind, or a missing `auto_merge`, lists nothing. So by default a person merges every bump-deps pull request and planned task. `triage-fix` is still a kind that the file may list, so a policy written for triage's removed fix path stays valid. But nothing reads it, because the factory opens no triage fix. This list only allows: the bars above and the review agent's other merge rules still apply. This repository lists nothing for bump-deps, because its lockfile changes install code that the deploy runs. For planned tasks, it lists `README.md`, `AGENTS.md`, Markdown under `docs/`, and the test files `apps/factory/src/**/*.test.ts` and `apps/website/src/*.test.ts`. So a planned task that changes only those files merges without a person. Tests may merge because the deploy runs them in a job of their own that holds no secrets. The job that deploys builds from its own checkout, restores no dependency cache that a test could have written, and runs no test. Nothing that runs with the deploy's secrets merges without a person. This covers the factory's code, `tsconfig.json` files, configs, dependencies, and a `.test.ts` under the website's `src/routes/` (which would be a route). It also covers the eval, which the Eval workflow runs with the AI Gateway secrets. The policy's former `triage_human_merge`, a list of paths that a person must merge, is refused: a file that still has it is invalid until you move it to `auto_merge`.
- `auto_merge_except` narrows `auto_merge`. A changed path that a list here matches is a person's to merge, whatever the allow list says. It can only narrow: it never lifts a bar or allows a path. Only `planned-task` has a list, because it is the one kind the review agent merges on its own judgement (a bump-deps pull request merges without a review to narrow). Its entries use `auto_merge`'s syntax and caps. It matches like the bars above, not like `auto_merge`: a path inside a listed directory, a parent of a listed path, and a symbolic link that can stand in for one all count, so it fails toward refusal. A missing key, or a missing kind, lists nothing. Any other kind, or an invalid pattern, makes the file invalid, and an invalid file merges no planned task.
- `tests_and_build_configs_run_at_deploy` says that the repository's tests and build configs run where its deploy credentials are. This repository's build configs do, so it sets the flag. Its tests run in a deploy job without secrets, but the flag bars them from bump-deps too. bump-deps then may not change any test file (`*.test.*`, `*.spec.*`) or any `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, at any depth.

Every field is optional, and the factory refuses other fields. The file is at most 16 KB, with at most 100 entries per list.

The policy only adds to the floor that the factory enforces on every repository. No policy can lift the floor. The floor is:

- the `.github/` rules (only re-pinned actions for bump-deps, nothing for a planned task);
- `.agents/` and `.vite-hooks/`;
- bump-deps' package manager rules (registry versions only; no `.npmrc`, `.pnpmfile.*`, patches, `patchedDependencies`, YAML or JSON5 project manifests, or added or removed lockfile importers);
- the review agent's merge rules.

A repository without the file gets that floor alone.

The factory reads the file through the GitHub API at the default branch's commit that the run cloned. It never reads it from the sandbox or a pull request, and it logs the read as `policy-read`. bump-deps reads it before the agent runs. The plan agent reads it before it writes or approves a board. The factory logs `policy-invalid` for any of these: an invalid file, anything at that path that is not a file (a directory, for example), or an `.agents` that is not a directory (a symbolic link or submodule). It never treats these as no policy, so a mistake never lowers the protection the repository asked for. bump-deps fails, and the plan agent refuses the board. Deleting the file is a commit to the default branch, which no agent can make, because the file is under `.agents/`. The review agent reads the file at the pull request's base commit when it reviews a planned task. It reads it again at the default branch's newest commit just before it merges one. It merges none that changes a path that `triage_forbidden` names, a path that its `auto_merge_except["planned-task"]` lists, or a path that its kind's `auto_merge` list does not list. Symbolic links count as described above: it reads their modes in the Git trees, and it counts every path as a possible symbolic link when a tree is too large to list. It also merges none while the file is invalid. It does not merge a planned task when GitHub's file list may be incomplete: when the list has a different number of files than the pull request's `changed_files`, or reaches its 3000-file cap.
