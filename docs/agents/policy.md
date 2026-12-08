# Repository policy

A repository can forbid the agents more paths than the factory always does. Commit `.agents/policy.json`:

```json
{
  "bump_deps_forbidden": ["apps/factory/src/"],
  "triage_forbidden": ["deploy/", "**/*.snap"],
  "auto_merge": {
    "triage-fix": ["README.md", "docs/**/*.md"],
    "bump-deps": [],
    "planned-task": []
  },
  "tests_and_build_configs_run_at_deploy": true
}
```

- `bump_deps_forbidden` lists paths bump-deps may not change, and `triage_forbidden` paths a triage fix may not change. bump-deps may not change either list's paths, since its pull request merges without review. An entry is a path prefix (a directory with or without its trailing `/`, or a file), or a glob, where `*` and `?` match within one directory and a `**` segment matches any number of them. Matching ignores case. A file or symbolic link written at a parent directory of an entry's literal part (`crates` for `crates/*/src/`) counts as a change to it, and so does a symbolic link at a parent of anything the entry could match up to its first `**` (`crates/oxc`), since the link can make a new match; a regular file there cannot.
- `auto_merge` lists, for each kind of the factory's own pull request, the paths it may change and still merge without a person: `triage-fix` for the review agent's merge of a triage fix, `bump-deps` for bump-deps' auto-merge, `planned-task` for the review agent's merge of a task the build agent built from an approved plan board (which must also stay within the task's `files`). Every changed path must be within an entry: it matches the entry, or is inside a directory the entry names, which an entry does only when it ends in `/` (so `README.md` allows that file but not `README.md/a.test.ts`). Unlike the lists above, a parent of a match never counts, and a symbolic link never merges without a person. A missing kind, or a missing `auto_merge`, lists nothing, so by default a person merges every triage fix, bump-deps pull request and planned task. It only allows: the bars above and the review agent's other merge rules still apply. This repository lists `README.md` and Markdown under `docs/` for triage fixes, nothing for bump-deps, whose lockfile changes install code the deploy runs, and nothing for planned tasks yet; nothing that runs at deploy (the factory's code, its `tsconfig.json` files, tests, configs, dependencies) merges without a person. The policy's former `triage_human_merge`, a list of paths a person must merge, is refused: a file that still has it is invalid until it moves to `auto_merge`.
- `tests_and_build_configs_run_at_deploy` says that the repository's tests and build configs run where its deploy credentials are, as this repository's do: its deploy runs the tests before it builds, in the same checkout. bump-deps then may not change any test file (`*.test.*`, `*.spec.*`) or `vite.config.*`, `vitest.config.*`, `vitest.workspace.*`, `cloudflare.config.*`, `wrangler.*`, `postcss.config.*`, `.postcssrc`, `.postcssrc.*` or `tailwind.config.*` file, at any depth.

Every field is optional, and other fields are refused. The file is at most 16 KB, with at most 100 entries per list.

The policy only adds to the floor the factory enforces on every repository, which no policy can lift: the `.github/` rules (re-pinned actions only for bump-deps, nothing for triage), `.agents/` and `.vite-hooks/`, bump-deps' package manager rules (registry versions only; no `.npmrc`, `.pnpmfile.*`, patches, `patchedDependencies`, YAML or JSON5 project manifests, or added or removed lockfile importers), and the review agent's merge rules. A repository without the file gets that floor alone.

The factory reads the file through the GitHub API at the default branch's commit the run cloned, never from the sandbox or a pull request, and logs it as `policy-read`. bump-deps reads it before the agent runs, triage before it writes a fix. An invalid file, anything at that path that is not a file (a directory, say), or an `.agents` that is not a directory (a symbolic link or submodule), is logged as `policy-invalid` and never treated as no policy, so a mistake never lowers the protection the repository asked for: bump-deps fails, and triage still posts its investigation but tries no fix, says why, and ends with `policyInvalid` in its `run-end` log; deleting the file is a commit to the default branch, which no agent can make, since the file is under `.agents/`. The review agent reads it at the pull request's base commit when it reviews a triage fix or a planned task, and again at the default branch's newest commit just before it merges one, and merges none that changes a path `triage_forbidden` names or its kind's `auto_merge` list does not list (symbolic links counted as above, by their modes in the Git trees, and every path counted as a possible symbolic link when a tree is too large to list), or while the file is invalid. Nor does it merge a triage fix when GitHub's file list may be incomplete: when it lists a different number of files than the pull request's `changed_files`, or reaches its 3000-file cap.
