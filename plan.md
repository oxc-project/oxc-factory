# Improvement plan as agreed with the user (r3, 2026-12-08 16:10Z)
Source note: docs/design/factory-improvement-plan.md @ 2e2e3d7 (design/factory-improvement-plan). This file applies the user's answers (decisions.md).

- Phase 0 (sessions, now): C2 log endpoint behind Access for sessions (Q1 "not now" rules out C1); A2 per-turn metrics; E2 transient retries without spending attempts; D4 relay watch (startup_failure alert); D3 static checks (relay forwards every routed label/command; labels exist). Signal: no pasted logs.
- #89 short status comment (sessions, now, beside phase 0): first item of phase 3.
- .agents/skills + drafted .github diffs rule (session; security-sensitive).
- Phase 1 (factory direction): D1 Workers-runtime tests only. No staging (Q5 no).
- Phase 3 (factory direction): questions first per the questions-first note (Q4 yes: its own recommendations), task size rule.
- Phase 2 (factory direction): A3 compaction + 413 as overflow; A5 eval set as a manual Actions workflow here; #73 per-repository models.
- Phase 4 (factory direction, after phase 2): E1 auto_merge planned-task for docs/tests; E3 skill drafts (now decided); #78; #76.
- Standing: Q2 bug fixes merge after gate+CI+review. Next live test = each factory direction, in production (Q6 adjusted).
- Issues: #89→3 (first), #73→2, #76/#78→4, #80 and #93 close after the live check, #25 umbrella.
