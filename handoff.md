# Handoff: factory-m1 report session r3 → r4 (2026-12-08 16:10Z)

From session_018ogydak4XLq2gxtf6vb8H8 (👑 oxc-factory self-dev M1 (r3)), rotated at ~380k context at the end of #43. Read decisions.md (all user decisions, quoted; newest at the end) and the end of progress.md. Mode: conversation mode, no dispatcher.

## State
- main at 157caf4 (#91), deployed? (deploy 48096895235 was queued at 15:43Z; check). Merged today under r3: #84 F18, #85 per-agent models (build DeepSeek V4.1 Flash→GLM-5.3; everyone else GLM-5.3→DeepSeek; no Opus), #83/#86/#87/#90/#92 (#43 t05–t09), #91 (triage fix for #88).
- #43: board done (fb87017), issue closed. Live merge-queue check BLOCKED: test PR #93 (conflicted, `merge: run`) → relay run 48094268315 (`pull_request_target`) startup_failure. The user said the Actions event policy is in place; waits on the user reading the run's error and the policy (Evaluate vs Active, workflow target, org/enterprise override). Re-label #93 only with the user's yes; close #93 and #80 once it passes.
- Issue #89 (F19): UI ticks don't save on the ~33 KB status comment; close-outs were done by API PATCH as the user.

## Workers
- session_018ogydabb2wKWhsVLkswcyA: #43 live test (2). Owns the live check on #93. Archive after it reports.
- session_018ogydbSRQcNHiVhtYCJaYp: t09 worker, done 15:26Z. Archive.

## The plan (user agreed the shape; start it)
Note: docs/design/factory-improvement-plan.md on design/factory-improvement-plan @ 2e2e3d7 (not merged). r3's full summary of phases with the user's answers applied is in decisions.md (Q1 not now, Q2 yes, Q3/.github decision, Q4 yes, Q5 no staging, Q6 production). Changes to the note: phase 0 log access = C2 (read-only log endpoint behind Access, service token for sessions via request_credential) since Q1 is "not now"; phase 1 = Workers-runtime tests only (no staging, no smoke suite); eval set runs as a manual Actions workflow here; next live test = a 3–5 task direction in production after phases 0 and 3.
Next steps, in order (the user's last "Go?" covered these; confirm in one line if unsure):
1. A worker updates the note with the answers above and the issue mapping (#89→phase 3 first, #73→2, #76/#78→4, #80/#93 close after live check, #25 umbrella) and opens it as a docs PR (docs-only: user approves the PR in that worker's session).
2. Phase 0 worker(s): A2 per-turn metrics, E2 transient retries, D4 relay watch, D3 static route/label checks, C2 log endpoint. Features → the user approves PRs.
3. #89 worker: short status comment (task table, states, links, boxes; briefs on the board page).
4. A session builds the .agents/skills + drafted-.github-diffs rule (decisions.md 16:10Z); security-sensitive, user approves.
5. Then the factory builds phases 1–4 as directions (a session writes each direction issue; the user adds `plan: run`).

## Gotchas (dated 2026-12-08)
- Approvals: workers' permission checks refuse relayed PR approvals and often auto_merge too; the user approves in the worker's session. The coordinator itself can enqueue (`gh api -X PUT repos/oxc-project/oxc-factory/pulls/N/ccr/auto_merge -f merge_method=squash`) and post/edit when the user asks here.
- Q2 standing: factory bug fixes merge once gate, CI and review pass, without asking.
- The user sometimes answers in the wrong session: if a worker says no approval arrived, tell the user which session.
- setup-repo: ERR_PNPM_BROKEN_LOCKFILE; workaround `npx -y pnpm@12.25.1 install --frozen-lockfile --dir <repo>` from /tmp, then `node_modules/.bin` on PATH.
- `/code-review` with no target diffs against a missing local main; pass the branch.
- Commits under the user's identity are sometimes refused by a worker's permission check; the user allows it in that session.
- `model-served` and run logs are only on the website (Access); sessions can't read them until phase 0's C2.
- Factory commands (`/review`, `/triage`) must be posted by the user (proxy footer).

## Branches for the user to delete
claude/build-placeholder-refusal, claude/per-agent-models, claude/rebase-skill, claude/relay-merge-label, factory/triage-88, test/rebase-live-43 (after the live check), plus r2's and r1's lists in this file's history.
