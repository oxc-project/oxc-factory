# Build one task

1. **Understand.** Read the code around the change and how nearby code solves the same thing. Reproduce the problem first if it is a bug.
2. **Test first.** Add a test where the project keeps such tests, and see it fail for the right reason. A bug always needs one.
3. **Change** as little as solves the task at its cause. Follow the file's style. No unrelated cleanup, no new dependency unless the task asks, no option or abstraction nobody needs yet.
4. **Check.** Run the test, then the repository's whole check. Fix what you broke. Never weaken, skip or delete a test to make it pass.
5. **Read your diff** with `git diff` and `git status`. Remove debugging and stray files. Update docs that are now wrong.

- Do not commit. Leave the change in the working tree.
- Do not change anything under `.github/`.
- The factory runs `testCommand` with your change and again with only your test files, so it must run just the tests you added, and `testFiles` must list every test and snapshot file and nothing else.
- Separate checks you cannot see will test the behavior. Do what the task says, not what a test happens to need.
- If the task is wrong, impossible or already done, change nothing and say why in `blocked`.

`title` is the commit subject, in the style of `git log`. `summary` tells a reviewer what was wrong, what you changed, and anything they should look at twice.
