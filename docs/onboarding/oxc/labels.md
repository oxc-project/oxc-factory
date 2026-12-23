# The `triage:` labels to create on oxc

The factory sets one of these state labels on an issue at the start and end of a triage run, and removes any other `triage:` label it finds on that issue. A run that a plain comment started (`any_comment`) sets none at its start, and changes nothing when the comments add nothing new. Only a maintainer adds `triage: skip`; the factory never sets it and never removes it.

| Label                    | Color    | Description                                                              |
| ------------------------ | -------- | ------------------------------------------------------------------------ |
| `triage: in progress`    | `fbca04` | The factory is triaging this issue                                       |
| `triage: needs info`     | `d876e3` | The factory needs more details; the author's reply reruns triage         |
| `triage: confirmed`      | `d93f0b` | The factory reproduced this bug                                          |
| `triage: not reproduced` | `c5def5` | The factory could not reproduce this                                     |
| `triage: accept`         | `c2e0c6` | The factory recommends this feature; its code owner decides              |
| `triage: decline`        | `f9d0c4` | The factory recommends against this feature; its code owner decides      |
| `triage: discuss`        | `bfdadc` | This feature needs a maintainer's decision; its code owner decides       |
| `triage: done`           | `ededed` | The factory triaged this issue                                           |
| `triage: failed`         | `b60205` | The factory's triage run failed                                          |
| `triage: skip`           | `ededed` | Keep the factory off this issue; a maintainer sets it, never the factory |

Create them from a clone of oxc, with the GitHub CLI:

```bash
gh label create "triage: in progress" --color fbca04 --description "The factory is triaging this issue"
gh label create "triage: needs info" --color d876e3 --description "The factory needs more details; the author's reply reruns triage"
gh label create "triage: confirmed" --color d93f0b --description "The factory reproduced this bug"
gh label create "triage: not reproduced" --color c5def5 --description "The factory could not reproduce this"
gh label create "triage: accept" --color c2e0c6 --description "The factory recommends this feature; its code owner decides"
gh label create "triage: decline" --color f9d0c4 --description "The factory recommends against this feature; its code owner decides"
gh label create "triage: discuss" --color bfdadc --description "This feature needs a maintainer's decision; its code owner decides"
gh label create "triage: done" --color ededed --description "The factory triaged this issue"
gh label create "triage: failed" --color b60205 --description "The factory's triage run failed"
gh label create "triage: skip" --color ededed --description "Keep the factory off this issue; a maintainer sets it, never the factory"
```

- The factory creates its nine state labels itself on the first run that writes to GitHub. Creating them by hand keeps the colors and descriptions deliberate. `triage: skip` it never creates, so create that one by hand.
- `triage: failed` already exists on oxc, with the description "Automated investigation failed unexpectedly". `gh label create` fails on a label that exists: keep the label, or edit its description with `gh label edit`.
- The bot's other labels go at cutover: `triage: fix pending`, `triage: fix rejected`, `triage: fix verified`, `triage: needs reproduction`, `triage: needs triage`, `triage: not actionable`, `triage: skipped`, `triage: unable to fix` and `triage: unable to reproduce`. The factory removes every `triage:` label it does not set on an issue it triages, and none of its states means the same thing. Retire them once `triage.yml` is gone.
- The plan agent creates its `plan:` labels on its first run. Create `plan: run` by hand, and `implement: run`, if you want them before that.
- The factory picks the priority and area labels only from labels oxc already has. `- P0` to `- P3` and the `A-*` labels exist; nothing to create.
