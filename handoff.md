# Handoff: factory-m1 report session → successor (2026-12-08)

From session_018ogydZuEASM2Bd7uvHEoM3 (👑 oxc-factory self-dev M1), rotated at the user's request.
Read decisions.md (every user decision, quoted) and the end of progress.md first.

## State
- main at 42d1d20; deploy and CI passed. Everything from this run is merged: #41, #42, #44 (M1), #45, #47, #51–#58 (M2 stack #59, incl. m9 `implement: run`, which removed `triage: implement`).
- Labels created: `plan: run`, `plan: approved`, `plan: stop`, `implement: run`. Deleted: `triage: implement`, `triage: feature proposed`. `plan: ready` / `plan: building` are created by the factory.
- Board run finished (dispatcher 2 session_018ogydZZLaXJwuyvo3zgBdX sent its final report; no tasks running). No scheduled check-ins pending from the report session.
- #50 is the user's POC; won't be merged; conflicts with main. Asked the user whether to close it (no answer yet).

## Next (with the user)
1. #43 end-to-end live test (user's decision: "#43 issue is what we need to test with this design"). Open question for the user: widen `auto_merge["planned-task"]` to `docs/**/*.md` for the test (needs a PR to .agents/policy.json), or merge by hand. Checklist is in the dispatcher's final report (progress.md / its message): plan: run → status comment + factory/plan-43 + /plans/43 → answers → plan: approved → builds (≤3) → review/fix rounds → merges → dependents → board `done`. Record the §9 live checks: updateRefs CAS, labeler attribution, orphan-branch PR refusal, triage review hand-off; plus fm6's two untested GitHub calls.
2. If a step stalls: read logs with `vpx apps/factory/scripts/logs.ts <id>`, workflow state with `vpx cf workflows instances get <id> --workflow-name <name>`; fix work goes to a worker, not the coordinator.
3. Optional docs PR with the gotchas below (user hasn't answered).
4. Branches for the user to delete: coord/factory-m1, factory-m1/* (all merged), wip/factory-m1-* (f04c, f04d, fm5, m0–m9, t01–t05). Earlier run: wip/factory-foundation-* except -t13, coord/factory-foundation.
5. M3 (not scoped): /answer-free conversation, prose coordinator, cross-repo. Triage adding `plan: run` itself is deferred until M2 has built a few features (decisions.md).

## Gotchas (dated 2026-12-08)
- setup-repo: ERR_PNPM_BROKEN_LOCKFILE on main's lockfile; fix `npx -y pnpm@12.25.1 -C <dir> install --frozen-lockfile` from /tmp, then `vp run -r typegen`.
- `vp check` misses some cloudflare.config.ts errors that `vp run ready` (typegen) catches; a new website route needs `vp build` before `vp check`.
- Tests can't import modules that import cloudflare:workflows; keep pure helpers in sibling modules.
- gh pr edit is GraphQL (blocked); use `gh api -X PATCH pulls/N`. The proxy footer on PR bodies is now accepted by the user's guide.
- The auto-mode check refused relayed approvals for PR opening and force-pushes; the user approves in the worker's own session. A weekly usage limit paused the run Dec 4 12:46Z – Dec 8 01:00Z; workers resumed by message.
