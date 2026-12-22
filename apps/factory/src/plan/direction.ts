/**
 * The plan workflow's GitHub reads: the direction issue and its writers' comments as they are
 * now, and who added the label that asked for the run. Called from inside workflow steps, with an Octokit
 * the step connected itself. Nothing here trusts the webhook payload.
 */
import {
  ensureLabels,
  hasMaintainAccess,
  hasWriteAccess,
  type Octokit,
  type RepoRef,
} from "../github.ts";
import { truncateHead } from "../tools.ts";
import { isBot, labelNames } from "../webhook.ts";
import { isCaptainCommand } from "../captain/webhook.ts";
import { captainRefusalReason, readCaptainRequest, type CaptainProof } from "../captain/command.ts";
import type { CaptainProofRecord } from "../captain/record.ts";
import { replyMarker } from "../captain/report.ts";
import { isPlanCommand } from "./amend-command.ts";
import { directionText, thousands, type DirectionPin } from "./board.ts";
import { changedAfterLabel } from "./implement.ts";
import { PLAN_LABELS, triggerLabel, type LabelTrigger } from "./webhook.ts";

export const MAX_BODY_CHARS = 20_000;
/**
 * Most characters of writers' comments a run reads, in total. Past it the run refuses before it
 * plans (`commentOverflow()`): the planner sees every comment whole, or the run stops, never a
 * cut. One comment can hold at most GitHub's own 65,536 characters (`MAX_COMMENT_CHARS` in
 * `fit.ts`), so no per-comment cap is needed.
 */
export const MAX_COMMENT_TOTAL_CHARS = 120_000;

/**
 * What a run that read too much comment text says instead of planning: the factory's own words,
 * never a writer's. Every run that reads the direction's comments carries it on `Direction`.
 */
export interface DirectionRefusal {
  /** One sentence: why the run refuses, with the totals, and no comment text. */
  reason: string;
  /**
   * One line per comment that does not fit: its id, its author and its length, never its text.
   * A run that posts its refusal shows these lines in a code block.
   */
  details: string[];
}

export interface DirectionComment {
  /** The comment's GitHub id, when the read had one. */
  id?: number;
  author: string;
  createdAt: string;
  /**
   * When the comment was last edited (`updated_at`), when the read had one. The carry decision
   * reads it: a comment edited after the board was planned may say something else than the
   * planner read, so a re-plan that cannot place it plans the whole board again.
   */
  updatedAt?: string;
  body: string;
}

/**
 * The direction as the planner sees it. Persisted as step output: public data. The issue body is
 * cut to `MAX_BODY_CHARS`; the writers' comments are whole, or `refusal` says why the run stops.
 */
export interface Direction {
  number: number;
  url: string;
  title: string;
  author: string;
  body: string;
  /** Writers' comments, oldest first, whole, the factory's own left out. */
  comments: DirectionComment[];
  pin: DirectionPin;
  /**
   * Why this run refuses to plan, when the comments hold more than `MAX_COMMENT_TOTAL_CHARS`
   * (`commentOverflow()`). A run that reads the direction carries it, and posts it instead of
   * planning; a direction without it may be planned from.
   */
  refusal?: DirectionRefusal;
}

/** SHA-256, in hex, of a direction's title and body (`directionText()`). */
export async function directionHash(title: string, body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(directionText(title, body)),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** An issue event as `listEvents` returns it, reduced to what `lastLabeled` reads. */
export interface ListedEvent {
  id: number;
  event: string;
  created_at: string;
  actor?: { login: string; type?: string } | null;
  label?: { name?: string } | null;
}

/** The last time a label was added to an issue: by whom, when, and the event's id. */
export interface Labeled {
  actor: string;
  bot: boolean;
  at: string;
  eventId: number;
}

/**
 * The last `labeled` event in `events` (oldest first, as GitHub lists them) that added `label`,
 * compared without case, or null if there is none.
 */
export function lastLabeled(events: readonly ListedEvent[], label: string): Labeled | null {
  const name = label.toLowerCase();
  const added = events
    .filter((event) => event.event === "labeled" && event.label?.name?.toLowerCase() === name)
    .at(-1);
  if (!added) return null;
  return {
    actor: added.actor?.login ?? "",
    bot: isBot(added.actor ?? undefined),
    at: added.created_at,
    eventId: added.id,
  };
}

/** Who last added `label` to the issue, from its events as GitHub has them now. */
export async function readLabeled(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  label: string,
): Promise<Labeled | null> {
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  return lastLabeled(events as ListedEvent[], label);
}

/**
 * Why the trigger's label, as the issue has it now (`labels`, and `labeled` from its events),
 * does not stand for the trigger, or null if it does: the issue still has the label, and the
 * events name its last adder, not a bot, as the webhook's sender (`trigger.labeler`). A sender
 * the events do not show yet (GitHub's events can lag the webhook) is refused, never credited
 * to an earlier adder.
 */
export function labelProblem(
  labels: readonly string[],
  labeled: Labeled | null,
  trigger: Pick<LabelTrigger, "kind" | "labeler">,
): string | null {
  const label = triggerLabel(trigger.kind);
  if (!labels.some((name) => name.toLowerCase() === label)) {
    return `the issue is no longer labeled ${label}`;
  }
  if (!labeled || !labeled.actor) return `the issue's events do not show who added ${label}`;
  if (labeled.bot) return `${label} was added by a bot, ${labeled.actor}`;
  if (!trigger.labeler || labeled.actor.toLowerCase() !== trigger.labeler.toLowerCase()) {
    return `the issue's events do not show ${trigger.labeler ?? "the webhook's sender"} as the last to add ${label}`;
  }
  return null;
}

/**
 * Reads one captain run's proof record from the captain's own Durable Object, by the request's
 * thread and the run's id (`CaptainProofRecord`): the issue the run wrote, the label it added and
 * the label's event id. The run passes the reader that asks its deployment's captain agent; a run
 * that passes none refuses every proof, since no record can be read.
 */
export type ProofReader = (proof: CaptainProof) => Promise<CaptainProofRecord | null>;

/** What a label check finds: who added the label and when, and the person the run names as its
 * approver (`by`: the labeler, or the maintainer a captain proof names), or why the run must not
 * act on the label. */
export type LabelCheck = { skip: string } | { refuse: string } | { labeled: Labeled; by: string };

/**
 * Checks the trigger's label against GitHub now: the issue still has it, its events name the
 * webhook's sender as its last adder (`labelProblem()`), and they can push. Returns who added it and when, or
 * why the run must not act on it (`refuse`: the factory says so on the issue and removes the
 * label; `skip`: the label is gone, so there is nothing to answer). A trigger that carries a
 * captain proof is checked by `checkCaptainProof()` instead, in place of the writer's event.
 */
export async function checkLabeler(
  github: Octokit,
  ref: RepoRef,
  trigger: LabelTrigger,
  labels: readonly string[],
  readProof: ProofReader = async () => null,
): Promise<LabelCheck> {
  if (trigger.captain !== undefined) {
    return await checkCaptainProof(
      github,
      ref,
      { ...trigger, captain: trigger.captain },
      labels,
      readProof,
    );
  }
  const labeled = await readLabeled(github, ref, trigger.issue, triggerLabel(trigger.kind));
  const problem = labelProblem(labels, labeled, trigger);
  if (problem) {
    const gone = !labels.some((name) => name.toLowerCase() === triggerLabel(trigger.kind));
    return gone ? { skip: problem } : { refuse: problem };
  }
  if (!(await hasWriteAccess(github, ref, labeled!.actor))) {
    return {
      refuse: `${labeled!.actor}, who added ${triggerLabel(trigger.kind)}, cannot push to the repository`,
    };
  }
  return { labeled: labeled!, by: labeled!.actor };
}

/**
 * Checks a captain proof against GitHub now, in place of a writer's label event
 * (`docs/design/captain-agent.md` §4): every piece the design names must still hold, read live,
 * or the run refuses and removes the label as it does for any label it cannot act on.
 *
 * - the proof names this run's own repository;
 * - the request comment, re-read by its id, still stands: still on its thread, still starting with
 *   the mention, its body still hashing to the delivered one (`readCaptainRequest()`), and its
 *   author is the trigger's `labeler` and passes `maintain` or `admin` now, not the organization
 *   membership a read-only request may rest on;
 * - the captain's own record for the run names this issue, this label and the label's event id,
 *   read from the captain's Durable Object (`readProof`), never from the trigger;
 * - the issue's events show that event, added by a bot, as the label's last adder;
 * - the label is still on the issue.
 *
 * A proof never approves a board: an `approve` trigger that carries one refuses, since
 * `plan: approved` stays a writer's own (§10 C). A plan run under a proof is otherwise the plan
 * run it always was, and its board still waits for that label.
 */
export async function checkCaptainProof(
  github: Octokit,
  ref: RepoRef,
  trigger: LabelTrigger & { captain: CaptainProof },
  labels: readonly string[],
  readProof: ProofReader,
): Promise<LabelCheck> {
  const label = triggerLabel(trigger.kind);
  const { captain } = trigger;
  const repo = `${ref.owner}/${ref.repo}`;
  if (captain.repo.toLowerCase() !== repo.toLowerCase()) {
    return { refuse: `the captain's proof names ${captain.repo}, not ${repo}` };
  }
  // Only a writer approves a board: the captain's request stands for the label it added, never
  // for `plan: approved`.
  if (trigger.kind === "approve") {
    return { refuse: `the captain cannot add \`${label}\`: only a writer approves a board` };
  }
  if (!labels.some((name) => name.toLowerCase() === label)) {
    return { skip: `the issue is no longer labeled ${label}` };
  }
  const read = await readCaptainRequest(github, ref, captain.request);
  if ("problem" in read) {
    return {
      refuse: `the captain's request no longer stands: ${captainRefusalReason(read.problem)}`,
    };
  }
  if (!trigger.labeler || read.author.toLowerCase() !== trigger.labeler.toLowerCase()) {
    return {
      refuse: `the captain's proof names ${trigger.labeler ?? "no labeler"} as the request's author, but the request is ${read.author}'s`,
    };
  }
  if (!(await hasMaintainAccess(github, ref, read.author))) {
    return {
      refuse: `${read.author}, whose request the captain handed on, is not a maintainer of the repository`,
    };
  }
  const record = await readProof(captain);
  if (record === null) {
    return { refuse: `the captain's run ${captain.run} recorded no proof of this request` };
  }
  if (record.issue !== trigger.issue) {
    return {
      refuse: `the captain's run recorded a write on #${record.issue}, not on #${trigger.issue}`,
    };
  }
  if (record.label.toLowerCase() !== label) {
    return {
      refuse: `the captain's run recorded \`${record.label}\`, not \`${label}\``,
    };
  }
  const labeled = await readLabeled(github, ref, trigger.issue, label);
  if (labeled === null || labeled.eventId !== record.eventId || !labeled.bot) {
    return {
      refuse: `the issue's events do not show the captain's own \`${label}\` event (${record.eventId}) as the last to add it`,
    };
  }
  return { labeled, by: read.author };
}

/**
 * Whether the issue changed after the captain's label in a way that refuses its implement run, or
 * null when nothing did (`docs/design/captain-agent.md` §4): under a proof the only change
 * allowed after the label is the captain run's own reply, which the captain posts once its write
 * is done and which carries the run's marker (`replyMarker()`). Any other comment, and any label
 * or other timeline event but the recorded one, refuses the run, as a title or body edit does
 * (`editedSinceLabel()`). The comment's author must be a bot: a person who copies the marker into
 * their own comment does not pass for the captain's reply.
 */
export async function changedUnderProof(
  github: Octokit,
  ref: RepoRef,
  issue: number,
  updatedAt: string,
  labeled: Labeled,
  run: string,
): Promise<string | null> {
  // Nothing moved since the label, as `changedAfterLabel()` reads it: nothing to allow.
  if (!changedAfterLabel(updatedAt, labeled.at)) return null;
  const labeledAt = Date.parse(labeled.at);
  const after = (time: string | null | undefined): boolean => {
    if (time === null || time === undefined) return false;
    const at = Date.parse(time);
    // A time that does not parse may be after the label: it refuses.
    if (Number.isNaN(at) || Number.isNaN(labeledAt)) return true;
    return Math.floor(at / 1000) > Math.floor(labeledAt / 1000);
  };
  const marker = replyMarker(run);
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  for (const comment of comments as ListedComment[]) {
    if (!after(comment.created_at) && !after(comment.updated_at)) continue;
    if (comment.body?.includes(marker) && isBot(comment.user ?? undefined)) continue;
    return "a comment the captain did not post";
  }
  const events = await github.paginate(github.rest.issues.listEvents, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  for (const event of events as ListedEvent[]) {
    if (!after(event.created_at)) continue;
    // The App's own label addition, which the proof rests on.
    if (event.id === labeled.eventId) continue;
    // A comment's own event: the comments above already refused one that is not the captain's.
    if (event.event === "commented") continue;
    return "a label or another event the captain did not make";
  }
  return null;
}

/** A comment as `listComments` returns it, reduced to what `writersComments` reads. */
export interface ListedComment {
  id?: number;
  user?: { login: string; type?: string } | null;
  body?: string;
  created_at: string;
  updated_at?: string;
  /**
   * GitHub's `author_association`: how the comment's author stands to the repository. It shows
   * who cannot push without a call (`associationCannotPush()`), which saves the live check.
   */
  author_association?: string;
}

/**
 * The `author_association` values that show a comment's author cannot push: GitHub's own names
 * for someone whose work landed without write access (`CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`),
 * a first-time commenter (`FIRST_TIMER`), a placeholder account (`MANNEQUIN`) and a stranger
 * (`NONE`). `OWNER`, `MEMBER` and `COLLABORATOR` may push, so they are live-checked, as is an
 * association GitHub did not send or one this list does not know.
 */
const NO_PUSH_ASSOCIATIONS: ReadonlySet<string> = new Set([
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
]);

/** Whether a comment's `author_association` shows its author cannot push, so no check is needed. */
export function associationCannotPush(association: string | undefined): boolean {
  return association !== undefined && NO_PUSH_ASSOCIATIONS.has(association.toUpperCase());
}

/**
 * The comments the planner may read, oldest first: those of people who can push, not bots, each
 * one whole. Nothing is cut here: GitHub caps one comment at 65,536 characters, so the only
 * limit is the total, which `commentOverflow()` measures and `readDirection()` refuses past. A
 * `/plan` command (`isPlanCommand()`) is no direction: an amend run acts on it, so a later
 * `plan: run` does not read it. A captain request (`isCaptainCommand()`) is no direction
 * either, whoever wrote it: the captain acts on it, never the planner (`routeAnswer()` ignores
 * it too), so it spends no author check.
 *
 * `canPush` is called at most once per distinct author, live. No number caps those calls: every
 * writer's comment is meant to reach the planner, so the pre-filter below is the cap the checks
 * get. Each comment is judged by its own `author_association`: a comment whose association shows
 * its author could not push when GitHub reported it (`associationCannotPush()`) is dropped and
 * spends no call. Any other comment, a missing or unknown association included, takes its
 * author's live answer, checked once and kept for that author's later comments. So someone who
 * commented before they could push and again after keeps the later comments.
 */
export async function writersComments(
  comments: readonly ListedComment[],
  canPush: (login: string) => Promise<boolean>,
): Promise<DirectionComment[]> {
  const checked = new Map<string, boolean>();
  const kept: DirectionComment[] = [];
  for (const comment of comments) {
    const login = comment.user?.login;
    if (!login || isBot(comment.user ?? undefined)) continue;
    // The mention is the captain's alone: a request is no direction, whoever wrote it.
    if (isCaptainCommand(comment.body)) continue;
    if (isPlanCommand(comment.body)) continue;
    if (associationCannotPush(comment.author_association)) continue;
    let writer = checked.get(login);
    if (writer === undefined) {
      writer = await canPush(login);
      checked.set(login, writer);
    }
    if (!writer) continue;
    kept.push({
      ...(comment.id === undefined ? {} : { id: comment.id }),
      author: login,
      createdAt: comment.created_at,
      ...(comment.updated_at === undefined ? {} : { updatedAt: comment.updated_at }),
      body: comment.body ?? "",
    });
  }
  return kept;
}

/**
 * Why a run must not plan on these comments, or null when they fit: past
 * `MAX_COMMENT_TOTAL_CHARS` characters in total the run refuses, and the refusal names every
 * comment that does not fit, oldest first, by its id, its author and its length — never its
 * text. A comment does not fit when it ends past the limit, so the one that crosses it is named
 * too. The reason is the factory's own sentence, fixed but for the two totals.
 */
export function commentOverflow(comments: readonly DirectionComment[]): DirectionRefusal | null {
  let total = 0;
  const over: DirectionComment[] = [];
  for (const comment of comments) {
    total += comment.body.length;
    if (total > MAX_COMMENT_TOTAL_CHARS) over.push(comment);
  }
  if (over.length === 0) return null;
  const limit = thousands(MAX_COMMENT_TOTAL_CHARS);
  return {
    reason: `the writers' comments hold ${thousands(total)} characters of text, over the ${limit} a run reads, so the run refuses rather than plan on a cut`,
    details: over.map(
      (comment) =>
        `comment ${comment.id === undefined ? "(no id)" : comment.id} by ${comment.author}: ${thousands(comment.body.length)} characters`,
    ),
  };
}

/**
 * Loads the direction issue as it is now, for a `plan` run, or why the run should not plan it:
 * it must be an open issue, not a pull request, whose `plan: run` a writer added
 * (`checkLabeler()`). Creates any missing plan label. The workflow removes `plan: run` in a
 * step of its own, so that a retry of this one still finds it.
 *
 * A direction whose writers' comments hold more than `MAX_COMMENT_TOTAL_CHARS` refuses here, so
 * the plan run posts why and stops before it plans (`commentOverflow()`), rather than plan on a
 * cut. The runs that read the direction directly carry the refusal on `Direction` instead.
 */
export async function loadDirection(
  github: Octokit,
  ref: RepoRef,
  trigger: LabelTrigger,
  readProof: ProofReader = async () => null,
): Promise<
  { skip: string } | { refuse: string } | { direction: Direction; labeled: Labeled; by: string }
> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: trigger.issue });
  if (issue.pull_request) return { skip: "it is a pull request" };
  if (issue.state !== "open") return { skip: "the issue is closed" };
  const checked = await checkLabeler(github, ref, trigger, labelNames(issue.labels), readProof);
  if (!("labeled" in checked)) return checked;
  const direction = await readDirection(github, ref, issue);
  // The plan run posts one line from load-direction (`#refuseLabel()`), so each comment that
  // does not fit rides in it: the writer sees which comment to shorten, and no comment text.
  if (direction.refusal !== undefined) {
    return { refuse: `${direction.refusal.reason}; ${direction.refusal.details.join("; ")}` };
  }
  return {
    labeled: checked.labeled,
    by: checked.by,
    direction,
  };
}

/** An issue as `issues.get` returns it, reduced to what `readDirection` reads. */
export interface LoadedIssue {
  number: number;
  html_url: string;
  title: string;
  body?: string | null;
  user?: { login: string } | null;
  updated_at: string;
}

/**
 * The direction as the planner sees it: `issue` as GitHub has it now, and its writers'
 * comments. Creates any missing plan label.
 */
export async function readDirection(
  github: Octokit,
  ref: RepoRef,
  issue: LoadedIssue,
): Promise<Direction> {
  const issueNumber = issue.number;
  const repoLabels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  await ensureLabels(
    github,
    ref,
    repoLabels.map((label) => label.name),
    Object.values(PLAN_LABELS),
  );
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issueNumber,
    per_page: 100,
  });
  const body = issue.body ?? "";
  const writers = await writersComments(comments, (login) => hasWriteAccess(github, ref, login));
  // Every run that reads the direction refuses here, before it plans on a cut: the refusal rides
  // on the direction, for the run to post.
  const refusal = commentOverflow(writers);
  return {
    number: issue.number,
    url: issue.html_url,
    title: issue.title,
    author: issue.user?.login ?? "ghost",
    body: truncateHead(body, MAX_BODY_CHARS),
    comments: writers,
    ...(refusal === null ? {} : { refusal }),
    pin: {
      title: issue.title,
      sha256: await directionHash(issue.title, body),
      updated_at: issue.updated_at,
    },
  };
}

/**
 * When the issue's body and title were last edited, as GitHub's GraphQL API records them (the
 * body's `lastEditedAt`; the newest title rename), `null` for never. The REST API has neither: its
 * `updated_at` also moves for labels and comments, and only to the second.
 */
export async function readEditTimes(
  github: Octokit,
  ref: RepoRef,
  issue: number,
): Promise<{ body: string | null; title: string | null }> {
  const data = await github.graphql<{
    repository: {
      issue: {
        lastEditedAt: string | null;
        timelineItems: { nodes: ({ createdAt?: string } | null)[] };
      } | null;
    } | null;
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          lastEditedAt
          timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 1) {
            nodes { ... on RenamedTitleEvent { createdAt } }
          }
        }
      }
    }`,
    { owner: ref.owner, name: ref.repo, number: issue },
  );
  const found = data.repository?.issue;
  if (!found) throw new Error(`GraphQL found no issue #${issue}`);
  const renamed = found.timelineItems.nodes.at(-1);
  if (renamed && typeof renamed.createdAt !== "string") {
    throw new Error(`GraphQL returned a title rename of #${issue} without its time`);
  }
  return { body: found.lastEditedAt, title: renamed?.createdAt ?? null };
}

/**
 * The pull request whose merge closed the issue, as GitHub's GraphQL API records the newest close
 * (`ClosedEvent.closer`), or `null` when a person, a commit, another repository's pull request or
 * anything else closed it. The REST
 * API does not say: its `closed` event names the merger and no pull request.
 */
export async function readClosingPull(
  github: Octokit,
  ref: RepoRef,
  issue: number,
): Promise<number | null> {
  const data = await github.graphql<{
    repository: {
      issue: {
        timelineItems: {
          nodes: ({
            closer?: {
              __typename?: string;
              number?: number;
              merged?: boolean;
              repository?: { nameWithOwner?: string };
            } | null;
          } | null)[];
        };
      } | null;
    } | null;
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          timelineItems(itemTypes: [CLOSED_EVENT], last: 1) {
            nodes { ... on ClosedEvent { closer { __typename ... on PullRequest { number merged repository { nameWithOwner } } } } }
          }
        }
      }
    }`,
    { owner: ref.owner, name: ref.repo, number: issue },
  );
  const found = data.repository?.issue;
  if (!found) throw new Error(`GraphQL found no issue #${issue}`);
  const closer = found.timelineItems.nodes.at(-1)?.closer;
  if (closer?.__typename !== "PullRequest" || closer.merged !== true) return null;
  // A pull request in another repository can close the issue too (`Closes owner/repo#N`).
  const name = closer.repository?.nameWithOwner?.toLowerCase();
  if (name !== `${ref.owner}/${ref.repo}`.toLowerCase()) return null;
  return typeof closer.number === "number" ? closer.number : null;
}
