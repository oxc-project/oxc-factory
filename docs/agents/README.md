# Agents

How each agent works, step by step, and how to use it on a repository.

- [bump-deps](bump-deps.md): keeps dependencies and toolchain pins up to date.
- [triage](triage.md): triages issues, fixes bugs, and implements approved feature requests.
- [review](review.md): reviews pull requests, and merges what it may.
- [plan](plan.md): turns a direction issue into an approved task board, and schedules its build.
- [build](build.md): builds one task of an approved board, and fixes it after review.

What a repository can commit to configure them:

- [Repository environments](environments.md): `.agents/environment.json`, the sandbox setup.
- [Repository policy](policy.md): `.agents/policy.json`, the paths the agents may not change.
