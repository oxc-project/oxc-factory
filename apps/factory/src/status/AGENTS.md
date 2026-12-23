# The status comment (`src/status/`)

What this folder's code must enforce: the one comment the factory keeps current on an issue and on
a pull request. Paths that start with `src/` are under `apps/factory/`. The board the comment shows
is the plan agent's (`src/plan/report.ts`); how a run reports itself is in `docs/agents/`.

- **One owner per comment.** The plan agent owns the status comment of an issue, and the review
  agent the one of a pull request: `agents.ts` keys both (`planAgent()`, `reviewAgent()`), and both
  extend `QueuedSandboxAgent`, so the owner lives in a Durable Object the deployment already binds
  and needs no binding of its own. Every other agent sends the owner its run boundaries; only the
  owner renders the comment and writes it. Never add a second writer: two writers would overwrite
  each other's lines.
- **Edits happen at run boundaries only.** A line changes when a run starts, ends, or moves to a
  phase, and at no other time. A run reports one boundary per event (`StatusEvent`), which the owner
  folds into one latest state per run (`applyEvent()`); a repeated boundary, and one that arrives
  after the run ended, change nothing. A record (`recordStatusEvent()`) needs the storage alone, no
  GitHub client and no step result, so the run queue and `enqueue()` record outside a Workflow step
  (t05, t06): never call GitHub there, and never return the state from a step. `blockConcurrencyWhile` serializes two records,
  so neither boundary is lost.
- **The write loop.** The owner's write step (`writeStatusComment()`) renders the latest state,
  writes the comment, and writes again when the state moved while its fetch to GitHub was out, at
  most `STATUS_WRITES` (3) times. A write reads the issue's comments once, edits the live comment
  when the current App wrote it, else posts its own beside a former App's (an App cannot edit
  another App's comment), then minimizes. A GitHub error is thrown, so the caller's step fails and
  its retry writes again; never catch it inside the write.
- **The sections are rendered here.** An issue's status comment is the board's own comment
  (`renderStatus()`) with this module's sections above it, and a pull request's is the sections
  above its own marker (`statusCommentMarker()`), with no board: the Now line, each task's latest run,
  the newest history, and the count line (`render.ts`). These rules live in this guide, never in
  `plan/AGENTS.md`: that guide is about the board, and the comment's sections are the owner's.
  - Always shown: the Now line and one line counting what is left out and linking the board page,
    at most `ALWAYS_LINES_MAX_BYTES` (600) together. They are charged to `COMMENT_MARGIN`, which is
    why the board comment fits `STATUS_BUDGET` and the whole render still fits
    `MAX_STATUS_BYTES`. Never let the board give way to the sections.
  - The rest shows only in the room that is left, runs first, then history: at most
    `MAX_SHOWN_SECTION_LINES` (5) lines per section, each section counting its own rest. A section
    that holds none of its lines gives way whole. No plan that fits today may be refused, so the
    sections always give way, never the board.
  - Every line holds the factory's fixed phrases, links, ids, counts and titles through
    `neutralize()`; a link names its repository (`/plans/<owner>/<repository>/<n>#tNN`,
    `/agents/<agent>/runs/<run-id>`). No line holds a box, a revision or status marker, or a
    `Task tNN:` line, so nothing in the sections can be ticked or quote-replied as feedback.
- **Minimizing.** `MINIMIZE_MARKERS` names the markers of the comments the factory no longer
  writes; a task that stops writing one adds its marker in the same change (t03, t04, t05). A write
  minimizes at most `MAX_MINIMIZED` (20) of the factory's own comments per write, found through
  `ownLogins`/`findOwn()` and `liveStatus()`, never a new check.
  - **Never minimize an ask.** A comment whose `askKind()` is not null stays, whatever marker it
    holds: asks still post as new comments, so they still notify, and
    `minimizeSupersededAsks()` in `plan/asks.ts` keeps handling them. Its text is the Now line.
  - A closed issue or pull request is left untouched, and nothing is backfilled: open ones move on
    their next event (Q2 a).
- **Tests.** The state, the sections and the minimize list are pure, so each is unit-tested beside
  its module; the write loop is tested with a fake GitHub (`StatusComments`) and a fake store, so
  no test needs a client.
