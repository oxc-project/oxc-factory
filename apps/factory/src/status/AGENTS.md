# The status comment (`src/status/`)

What this folder's code must enforce: the one comment the factory keeps current on an issue and on
a pull request. Paths that start with `src/` are under `apps/factory/`. The board the comment shows
is the plan agent's (`src/plan/report.ts`); how a run reports itself is in `docs/agents/`.

- **One owner per comment.** The plan agent owns the status comment of an issue, and the review
  agent the one of a pull request: `agents.ts` keys both (`planAgent()`, `reviewAgent()`), and both
  extend `QueuedSandboxAgent`, so the owner lives in a Durable Object the deployment already binds
  and needs no binding of its own. Every other agent sends the owner its run boundaries; only the
  owner renders the comment. On an issue, never add a second writer: a second Workflow would write
  an old board back. On a pull request the review run and the advance both write it (`#status()` in
  `review/workflow.ts`, `#writePullStatuses()` in `plan/workflow.ts`), so everything its sections
  show is kept in the review agent's state, never passed by one writer: both render the same state,
  and a write whose state moved re-renders (`StatusOwner.writeStatusComment()`).
- **Only plan runs write an issue's status comment.** The owner's write is a Workflow step of a
  plan run, which hands it `this.agent` as its reader (`statusState()`) and
  `githubStatusComments()` made with the step's own client: the board, the client and the
  credentials stay in the step, and the agent never writes to GitHub. Every other agent records its
  event and leaves the write to a plan run, because the write loop reads the events again, not the
  board: a second Workflow would write an old board back.
- **Edits happen at run boundaries only.** A line changes when a run starts, ends, or moves to a
  phase, and at no other time. A run reports one boundary per event (`StatusEvent`), which the owner
  folds into one latest state per run (`applyEvent()`); a repeated boundary changes nothing, and so
  does one that arrives after the run ended, except that a run's own end may update its result and
  revision, as a run that fails after it published does. A record (`recordStatusEvent()`) needs the
  storage alone, no GitHub client and no step result, so the run queue and `enqueue()` record
  outside a Workflow step (t05, t06): never call GitHub there, and never return the state from a
  step. `blockConcurrencyWhile` serializes two records, so neither boundary is lost.
- **The write loop.** The owner's write step (`writeStatusComment()`) renders the latest state,
  writes the comment, and writes again when the state moved while its fetch to GitHub was out, at
  most `STATUS_WRITES` (3) times. A write reads the issue's comments once, edits the live comment
  when the current App wrote it, else posts its own beside a former App's (an App cannot edit
  another App's comment), then minimizes. A GitHub error of the list, the create or the edit is
  thrown, so the caller's step fails and its retry writes again; never catch it inside the write.
  Minimizing is best effort: its error is logged, since GitHub may refuse a former App's comment.
- **The sections are rendered here.** An issue's status comment is the board's own comment
  (`renderStatus()`) with this module's sections above it, and a pull request's is the sections
  above its own marker (`statusCommentMarker()`), with no board: the Now line, the Planning lines,
  the Plan changes, each task's latest run, the newest history, and the count line (`render.ts`).
  These rules live in this guide, never in `plan/AGENTS.md`: that guide is about the board, and the
  comment's sections are the owner's.
  - **Planning.** A plan, answer or tasks run records its end and its result before its last write
    (`StatusEvent.result`, `revision`): one line per such run, with its run page, the board revision
    it wrote as a short commit link, and what it did in one line. A run that recorded no result has
    no line.
  - **Plan changes.** The board's `what_changed` gives one line per task the last re-plan changed,
    added or dropped, with the planner's reason (`plan/report.ts`, `boardChanges()`). On hold no
    status is written, so these lines cannot show, and the advance posts one ask per reason instead
    (`onHoldAsk()`).
  - Always shown: the Now line and one line counting what is left out and linking the board page,
    at most `ALWAYS_LINES_MAX_BYTES` (600) together. They are charged to `COMMENT_MARGIN`, which is
    why the board comment fits `STATUS_BUDGET` and the whole render still fits
    `MAX_STATUS_BYTES`. Never let the board give way to the sections.
  - The rest shows only in the room that is left, in the sections' order (Planning, Plan changes,
    runs, history): at most `MAX_SHOWN_SECTION_LINES` (5) lines per section, each section counting
    its own rest. A section that holds none of its lines gives way whole. No plan that fits today
    may be refused, so the sections always give way, never the board.
  - Every line holds the factory's fixed phrases, links, ids, counts and titles through
    `neutralize()`; a link names its repository (`/plans/<owner>/<repository>/<n>#tNN`,
    `/agents/<agent>/runs/<run-id>`). No line holds a box or a status marker, a `Board revision:`
    line or a `Task tNN:` line, so nothing in the sections can be ticked or quote-replied as
    feedback. A Planning line names the revision its run wrote as a short commit link, which the
    comment's shown revision does not read.
- **Minimizing.** `MINIMIZE_TESTS` holds one small test of a comment's body per comment the factory
  no longer writes, because a marker alone cannot say which run note stopped; a task that stops
  writing one adds its test in the same change (t03, t04, t05). A write minimizes at most
  `MAX_MINIMIZED` (20) of the factory's own comments per write, found through `ownLogins`/`findOwn()`
  and `liveStatus()`, never a new check.
  - **Never minimize an ask.** A comment whose `askKind()` is not null stays, whatever marker it
    holds: asks still post as new comments, so they still notify, and
    `minimizeSupersededAsks()` in `plan/asks.ts` keeps handling them. Its text is the Now line.
  - A closed issue or pull request is left untouched, and nothing is backfilled: open ones move on
    their next event (Q2 a).
- **A pull request's comment.** One per pull request the App opened itself — a build's, a triage
  fix's (`factoryPullRequest()` in `changes.ts`, a former App's included). A person's gets none
  (Q9 a), and neither does a closed or merged one, beyond the last writes of a review that was going
  when it closed or that merged it. Two writers may post the first comment at once: the oldest
  stays, and the newer one's writer deletes it (`StatusOwner`'s `#settle()`).
  - It has no board: the owner's write input holds no status, and the sections render above the
    owner's own marker (`statusCommentMarker()`), by which the next write finds it. Its sections
    are Built from, Reviews, Rebuilds, and Rebase and merge (`statusSections()` in `render.ts`); it
    has no Planning, Plan changes, Runs or History.
  - **Built from** names the issue and task of the newest build run that recorded them
    (`StatusEvent.issue`, t04), the task's brief as `/plans/<owner>/<repository>/<n>#tNN`, and that
    run's page. A fix round's run is never it, though it names the same task: the run keeps the round
    a boundary named (`StatusRun.round`), which outlives the bounded history.
  - **Reviews** gives one line per review run that posted a verdict: its page, its verdict, and the
    pull request review it posted (`StatusEvent.review`), which stays a review because its findings
    are inline.
  - **Rebuilds** gives one line per fix round, with its run page and why it ran (`StatusEvent.why`),
    both kept on the run (`fixRoundPhase()`, `fixRoundOf()`) so a round that ended keeps its line.
  - **Rebase and merge** gives one line per rebase run, with its result, and one per merge step a
    review run made, with what GitHub reported (`StatusEvent.merge`); a review that made no merge
    step has none.
  - The **Now** line uses the factory's fixed phrases: `Review queued`, `In review`,
    `Fix round N running`, `Waiting for checks to merge` and `Merged` (`pullNow()`), and the state's
    own words for anything else. `Merged` comes first: nothing writes the comment after a merge.
  - **Review queued.** `enqueue()` records it (`REVIEW_QUEUED`, through the base class's
    `recordStatusEvent()`), with no GitHub read and no client, for a trigger that waits for a slot
    and starts a review — never a writer's `/fix`. The run's first step replaces it with its start,
    so a waiting review reads as waiting. When a newer trigger replaces the waiting one, or `#start()`
    answers `duplicate`, the queue records that trigger's line as ended, and a run that ends before it
    recorded a start (a draft, `review: skip`) ends it itself (`#endWait()`), so it never outlives its
    run. A redelivery of the waiting trigger ends nothing, and a wait never replaces what a run
    recorded (`applyEvent()`). The queue never writes a comment.
  - **The advance writes it too.** A plan advance writes each open factory pull request's comment in
    its `advance-status` step, for the pull requests the board's status names — never the trigger's —
    and skips one whose review agent holds no event. A failed write is logged and never fails the
    step, and a merged pull request is left untouched (t05 relies on it).
- **Tests.** The state, the sections and the minimize list are pure, so each is unit-tested beside
  its module; the write loop is tested with a fake GitHub (`StatusComments`) and a fake store, so
  no test needs a client.
