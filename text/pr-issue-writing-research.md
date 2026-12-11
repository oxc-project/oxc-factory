# What good PR descriptions, reviews and bot comments look like

Standard-mode research. Each point links its source. "UNSOURCED" marks inference.

## 1. PR description / change description

Agreed points:
1. **Lead with a short imperative summary.** Google asks for a "complete imperative sentence" ([Google CL descriptions](https://google.github.io/eng-practices/review/developer/cl-descriptions.html)). The kernel says to phrase it as orders to the codebase ([kernel submitting-patches](https://www.kernel.org/doc/html/latest/process/submitting-patches.html)). Node uses `subsystem: imperative verb`, about 50 characters ([Node pull-requests guide](https://github.com/nodejs/node/blob/main/doc/contributing/pull-requests.md)).
2. **Explain why, not only what.** Google wants the problem, why this approach, its shortcomings, and background. The kernel says to start with the underlying problem that justifies the change, including user-visible impact.
3. **Record what the code cannot show.** Google: decisions that are not visible in the code. The kernel: costs and trade-offs. Quantify any performance claims with numbers.
4. **Make it self-contained.** Google and the kernel both say to summarize linked context rather than rely on a link alone. A link can rot.
5. **One logical change.** The kernel says a long description signals the patch should be split.
6. **Keep it accurate after review.** Google says to check the description still matches the change.
7. **Link issues with a fixed keyword.** Node uses `Fixes:` and `Refs:` with full URLs.

Sources say NOT to include or do:
- Vague text such as "Fix bug" or "Phase 1" (Google).
- Narration like "[This patch] makes..." or "I changed..." (kernel).
- A bare commit SHA with no summary (kernel).
- A pointer to earlier versions instead of restating the discussion (kernel).
- Too many tags in the first line (Google).
- **Restating the diff or listing changed files or tests: none of these sources asks for it.** The sources only say what to include. No cited source explicitly bans file lists, so that ban is an inference from "why over what" and the kernel's "plain English so a reviewer can check the code behaves as intended" (UNSOURCED as an explicit rule).
- GitHub's own docs give no content guidance. They say only to add a title and description ([GitHub: creating a PR](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request)). Templates are the repository's choice ([GitHub: templates](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/about-issue-and-pull-request-templates)).

## 2. Review and review comments

Agreed points:
1. **Comment on the code, not the person.** Be courteous ([Google: writing comments](https://google.github.io/eng-practices/review/reviewer/comments.html)).
2. **Explain the reason.** Say which practice applies or how the change improves code health (Google).
3. **Label severity.** Google uses Nit, Optional, Consider and FYI. [Conventional Comments](https://conventionalcomments.org/) uses `label (decoration): subject`. Its labels are praise, nitpick, suggestion, issue, todo, question, thought, chore and note. Its decorations are non-blocking, blocking and if-minor. The stated purpose is that the author can tell what is required, and that comments can be parsed by machines.
4. **Point out the problem; do not always prescribe the fix.** The author owns the solution (Google). Conventional Comments pairs an `issue` with a `suggestion` where possible.
5. **Approve once the change improves code health.** Do not hold out for perfect ([Google: reviewer standard](https://google.github.io/eng-practices/review/reviewer/standard.html)).
6. **Fix unclear code in the code.** If it confuses the reviewer, make the code clearer instead of explaining it in the review tool (Google).
7. **Praise sincerely and specifically.** Name what is good and why (Google; Conventional Comments says "not false").

Sources say NOT to:
- Make personal or accusatory remarks.
- Demand changes without a reason.
- Leave comments unlabeled.
- Treat every comment as mandatory.
- Stack many decorations (Conventional Comments).

## 3. Issue status and bot comments

Sourced:
- **One comment, edited in place.** The common pattern is to find the bot's earlier comment by author plus a stable marker string, update it, and create one only if none exists. The peter-evans actions work this way, and `edit-mode: replace` overwrites a build-output comment rather than extending it ([peter-evans/create-or-update-comment](https://github.com/peter-evans/create-or-update-comment)). The squawk-github library does the same. Search-result summary: [squawk-github](https://docs.rs/squawk-github/latest/src/squawk_github/lib.rs.html).
- **Why:** users report notification floods when a bot posts a new comment on every run ([SonarSource community](https://community.sonarsource.com/t/github-action-pr-edit-comment-instead-of-create-comment/69938)).
- **Match on a marker, not just the author.** A shared bot identity can make a tool overwrite other tools' comments (squawk docs). A too-strict bot check also makes a tool post duplicates ([preactjs/compressed-size-action#79](https://www.github.com/preactjs/compressed-size-action/issues/79)). A tool upgrade has caused duplicates too ([danger-js#1347](https://github-redirect.dependabot.com/danger/danger-js/issues/1347)).
- **Trade-off:** an edit does not notify subscribers, so an author may miss a new status. One eslint-github-bot discussion raised this ([eslint-github-bot#137](https://Www.github.com/eslint/eslint-github-bot/issues/137)). Some tools make editing opt-in. tfcmt needs `-patch` ([DEV post](https://dev.to/suzukishunsuke/tfcmt-supports-updating-comments-ebg)).
- **Renovate keeps one open config-warning issue at a time.** `configWarningReuseIssue` can reopen an old issue instead of opening a new one ([Renovate options](https://docs.renovatebot.com/configuration-options/)). Renovate also offers a Dependency Dashboard issue, but I read only the options list, not its description.
- **Rust's triagebot varies its message by audience.** A short welcome for returning authors and a longer one for first-timers. It stays silent if the author already used `r?` ([rust-forge triagebot](https://github.com/rust-lang/rust-forge/blob/master/src/triagebot/pr-assignment.md)).
- **Issue forms** can require structured fields so issues are actionable (GitHub templates docs above).

Not sourced:
- GitHub's docs say nothing about whether editing a comment notifies anyone ([GitHub notifications](https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications)). "Edits do not notify" comes from community reports only.
- I found no authoritative source on the content of a status update (what to include or cut). The advice below is inference.
- Inferred rules for bots: post only on change of state, say only what changed since the last post, omit what the reader already knows (the issue text, the diff), and use a new comment only when someone must be alerted, such as a blocked state, an error or a question for a human. UNSOURCED.

## Takeaways for our bots (inference from the above)
- A PR body should hold the why, the approach, trade-offs and one verification sentence. Leave out the file list, test list and diff restatement.
- Review comments should carry a label, a reason and a blocking flag, and be short.
- Keep one sticky status comment with a hidden marker. Edit it for routine progress. Post a new comment only when a human must act.
