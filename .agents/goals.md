# Goals

What the factory may build here without asking. One goal per line. Anything not listed waits for `/approve`.

## Wanted

- Fix anything that makes a run fail, hang or report something untrue.
- Make the website clearer about what the factory is doing and why it stopped.
- Keep dependencies up to date.
- Keep the docs true to the code.
- Make the code smaller without changing what it does.
- Add tests for behavior that has none.

## Refused

- New agents, new autonomy levels, or more kinds of write access.
- Any way around the rules in `src/core/policy.ts`.
- A second platform, queue or database beside Cloudflare Workers, Durable Objects and Workflows.
- Public endpoints.
- Settings for things that have one right answer.
