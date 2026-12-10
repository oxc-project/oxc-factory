# Agents

How each agent works, step by step, and how to use it on a repository.

- [bump-deps](bump-deps.md): keeps dependencies and toolchain pins up to date.
- [triage](triage.md): triages issues, fixes bugs, and evaluates feature requests.
- [review](review.md): reviews pull requests, and merges what it may.
- [plan](plan.md): turns a direction issue into an approved task board, and schedules its build.
- [build](build.md): builds one task of an approved board, opens its pull request, and fixes it after review.
- [rebase](rebase.md): rebases labeled pull requests onto the default branch, one at a time, and hands them to review to merge.

How the factory's own model choices are measured:

- [eval](eval.md): scores a named Workers AI model on cases recorded from the factory's history, for comparing a model, prompt or limit change.

What a repository can commit to configure them:

- [Repository environments](environments.md): `.agents/environment.json`, the sandbox setup.
- [Repository policy](policy.md): `.agents/policy.json`, the paths the agents may not change.
- [Repository models](models.md): `.agents/models.json`, the Workers AI models each agent runs on.
