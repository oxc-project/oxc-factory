# Plan the work

Split the job into tasks. Each becomes one pull request that is built, checked and merged on its own, and the default branch must work after every merge.

- Read the code before you split it. Name the files and functions that change.
- Prefer few tasks. Two is better than five. Split along behavior ("parse the option", "report it"), not along layers or files.
- Tasks that change the same files must depend on each other: tasks without a dependency are built at the same time.
- Preparation that changes no behavior comes first, as its own `chore`.
- Each task carries its own tests and docs. Never plan a "write tests" or "update docs" task.
- `brief` must stand alone. Whoever builds it sees neither the issue nor the other tasks.
- `acceptance` is observable behavior with concrete inputs and outputs.
- If the goals refuse the job, or a choice would be costly to undo and nothing written settles it, ask instead. Give your recommended answer in the question. Do not ask about details you can decide.

`summary` is posted on the issue: the approach in a few sentences, and what you left out on purpose.
