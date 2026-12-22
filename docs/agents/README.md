# Agents

How each agent works, step by step, and how to use it on a repository.

- [bump-deps](bump-deps.md): the weekly dependency upgrade, built as a one-task board.
- [triage](triage.md): triages issues, hands confirmed bugs to the plan agent, and evaluates feature requests.
- [review](review.md): reviews pull requests, and merges the ones it may merge.
- [plan](plan.md): turns a direction issue into an approved task board, and schedules its build.
- [build](build.md): builds one task of an approved board, opens its pull request, and fixes it after review.
- [rebase](rebase.md): rebases labeled pull requests onto the default branch, one at a time, and hands them to review to merge.
- [captain](captain.md): answers a maintainer's mention on an issue or pull request with one reply, and does the writes the request asks for, each with its own check.

How the factory files issues for itself, and what the hourly sweep finds:

- [Self-filing and the sweep](self-filing.md): the issues the factory files itself, the day's cap, the red-main hold and the hourly sweep.

How we measure the factory's own model choices:

- [eval](eval.md): scores a named Workers AI model on cases recorded from the factory's history. Use it to compare a model, prompt or limit change.

What a repository can commit to configure the agents:

- [Repository environments](environments.md): `.agents/environment.json`, the sandbox setup, every config key, the deployment's caps and the build cache.
- [Repository policy](policy.md): `.agents/policy.json`, the paths the agents may not change.
- [Repository models](models.md): `.agents/models.json`, the Workers AI models each agent runs on.
