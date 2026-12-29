# Resolve a merge conflict

A merge is in progress. Keep what both sides meant.

- For each conflict, read the commits behind both sides: `git log -p --merge -- <file>`. Know why each side changed before you choose.
- If both added something, keep both. If the default branch moved or renamed code, carry the pull request's change to its new place.
- Regenerate lockfiles, snapshots and generated files with the project's own command. Never merge them by hand.
- Change only the files that conflict, and lockfiles. The factory compares every other file with a plain merge and sends back any difference.
- Remove every conflict marker, then run the repository's check.

`summary`: for each file, what the two sides wanted and how you combined them.
