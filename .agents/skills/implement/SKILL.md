---
name: implement
description: Implement an approved standalone feature request in oxc-factory. Use when an assigned maintainer asks the factory to implement a feature on a GitHub issue.
---

# Implement a feature

Build only what the issue and approving assignee describe. If the design is not clear enough to build, report the decision the maintainer needs to make.

- Follow `AGENTS.md` and the surrounding code. Add tests for the new behavior and update the documentation for what changes.
- Do not change `.github/`, `.agents/` or `.vite-hooks/`, or weaken a check. If a maintainer must change a protected file or configure a service, list the remaining work in `maintainerNotes`.
- Run `vp run ready` from the repository root. Do not report success if a required check fails.
