# Working on oxc-factory

An autonomous software factory: one Cloudflare Worker that maintains GitHub repositories. Read [docs/design.md](docs/design.md) before you change `src/core`.

- `vp run ready` runs everything CI runs. Run it before you finish.
- `vp test` runs the unit tests (`src/**/*.test.ts`, pure modules, Node). `vp run test:workers` runs the whole Worker in workerd with GitHub, the model and the container faked (`test/`).
- Import tests from `vite-plus/test` and `defineConfig` from `vite-plus`.

## Where things are

- `src/core/reconcile.ts`: what each item needs next. Pure. Most behavior changes belong here.
- `src/core/policy.ts`: what may be written and merged. Pure. No setting or agent gets around it.
- `src/core/repo.ts`: the loop and all state. `src/core/agent.ts`, `runner.ts` and `workflow.ts`: one run.
- `src/core/github.ts`: the only code that writes to GitHub. Every write checks the level first.
- `src/core/sandbox.ts`, `egress.ts` and `network.ts`: the container, and what it can reach.
- `src/core/settings.ts`: what an admin sets. `config.ts`: what a repository sets in `.agents/factory.json`. `model.ts`: the models and their prices.
- `src/agents/`: one file per agent. `skills/`: what each model is told.
- `src/web/`: the website.

## Rules

- One Worker, one Workflow. A new job is a new file in `src/agents`, not a new service, queue or table.
- Never react to an event. Compare what is with what should be, in `reconcile.ts`, so a lost minute costs nothing.
- Code decides, a model only judges. If code can check a report, do that instead of asking for it in a prompt.
- No token enters the sandbox, a prompt, a step result or storage.
- Text from a model reaches GitHub only through `render.ts`.
- Text from people reaches a model only inside `untrusted()`, or `maintainer()` for someone with write access.
- Every stage of a run may happen twice. Make it safe.
- Pin GitHub Actions to a full commit SHA with a `# vX.Y.Z` comment. The organization rejects tags.
- Update `README.md` and `docs/design.md` in the change that makes them wrong. `README.md` is for people who use the factory, `docs/design.md` for how it works.
- Keep it small. Delete what a change makes unused.
