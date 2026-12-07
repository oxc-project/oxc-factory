# implement

Turns a standalone feature issue into a verified pull request. Use it when the design is already clear, including when it was worked out locally. Put the brief, scope and done conditions on the issue; the agent cannot see a local conversation. Triage can recommend taking a feature and find a code owner, but does not start implementation.

1. An assignee with push access adds `implement: run`. The workflow checks the current issue, the latest GitHub label event and the assignee's live access. It does not start on an issue with a `plan:` label; a direction issue belongs to its board.
2. On acceptance, it consumes the request label and sets `implement: in progress`. It starts a fresh Think conversation and sandbox, and reads `.agents/skills/implement/SKILL.md` and the repository policy from GitHub at the cloned commit. The issue is the brief; any approval guidance comes from what the verified approver wrote there.
3. The factory checks the actual diff against the cloned commit, rejects protected paths, and runs `vp run ready` independently. It applies the same path checks again at publication and confirms the issue and approver are still eligible. The sandbox does not hold GitHub write credentials.
4. On success it opens or updates the App's PR from `factory/feature-<number>`, sets `implement: ready for review`, and requests review. The factory never overwrites someone's work on that branch. The review agent can review the PR but never merges it; a person does. On merge, the PR closes its issue and the factory removes its implementation state. If the current PR closes without merging, the factory marks an open issue `implement: needs attention`.
5. When a run cannot produce a verified PR, it sets `implement: needs attention` and reports what happened. Add guidance and reapply `implement: run` to retry. A transport redelivery is not a new approval.

## Using it on a repository

Use the repository configured by `TRIAGE_REPO`. Commit the implementation skill and use the Factory relay workflow, or subscribe the App webhook to Issues and Pull requests. Create the `implement: run` label once before anyone needs it. The factory creates its own state labels on demand.

The old `triage: implement` label is no longer a trigger. Existing labels do not migrate into new approvals; apply `implement: run` explicitly after deploying.
