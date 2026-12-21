/**
 * The plan workflow's GitHub reads: the direction issue and its writers' comments as they are
 * now, and who added the label that asked for the run. Called from inside workflow steps, with an Octokit
 * the step connected itself. Nothing here trusts the webhook payload.
 */
import { ensureLabels, hasWriteAccess, type Octokit, type RepoRef } from "../github.ts";
import { truncateHead } from "../tools.ts";
import { isBot, labelNames } from "../webhook.ts";
import { isCaptainCommand } from "../captain/webhook.ts";
import { isPlanCommand } from "./amend-command.ts";
import { directionText, type DirectionPin } from "./board.ts";
import { PLAN_LABELS, triggerLabel, type LabelTrigger } from "./webhook.ts";

export const MAX_BODY_CHARS = 20_000;
export const MAX_COMMENT_CHARS = 4_000;
/** Most comments the planner sees, newest kept. */
export const MAX_COMMENTS = 50;
/** Most distinct comment authors whose write access is checked, newest first. */
export const MAX_AUTHORS = 20;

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

/** The direction as the planner sees it. Persisted as step output: public data, truncated. */
export interface Direction {
  number: number;
  url: string;
  title: string;
  author: string;
  body: string;
  /** Writers' comments, oldest first, the factory's own left out. */
  comments: DirectionComment[];
  pin: DirectionPin;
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
 * Checks the trigger's label against GitHub now: the issue still has it, its events name the
 * webhook's sender as its last adder (`labelProblem()`), and they can push. Returns who added it and when, or
 * why the run must not act on it (`refuse`: the factory says so on the issue and removes the
 * label; `skip`: the label is gone, so there is nothing to answer).
 */
export async function checkLabeler(
  github: Octokit,
  ref: RepoRef,
  trigger: LabelTrigger,
  labels: readonly string[],
): Promise<{ skip: string } | { refuse: string } | { labeled: Labeled }> {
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
  return { labeled: labeled! };
}

/** A comment as `listComments` returns it, reduced to what `writersComments` reads. */
export interface ListedComment {
  id?: number;
  user?: { login: string; type?: string } | null;
  body?: string;
  created_at: string;
  updated_at?: string;
}

/**
 * The comments the planner may read: those of people who can push (`canPush`, called once per
 * author, for at most `MAX_AUTHORS` authors, newest first; later authors are left out), not
 * bots. The newest `MAX_COMMENTS`, oldest first, bodies truncated. A `/plan` command
 * (`isPlanCommand()`) is no direction: an amend run acts on it, so a later `plan: run` does not
 * read it, and it counts toward no cap. A captain request (`isCaptainCommand()`) is no
 * direction either, whoever wrote it: the captain acts on it, never the planner
 * (`routeAnswer()` ignores it too), so it counts toward no cap and spends no author check.
 */
export async function writersComments(
  comments: readonly ListedComment[],
  canPush: (login: string) => Promise<boolean>,
): Promise<DirectionComment[]> {
  const checked = new Map<string, boolean>();
  const kept: DirectionComment[] = [];
  for (const comment of [...comments].reverse()) {
    if (kept.length >= MAX_COMMENTS) break;
    const login = comment.user?.login;
    if (!login || isBot(comment.user ?? undefined)) continue;
    // The mention is the captain's alone: a request is no direction, whoever wrote it.
    if (isCaptainCommand(comment.body)) continue;
    if (isPlanCommand(comment.body)) continue;
    let writer = checked.get(login);
    if (writer === undefined) {
      if (checked.size >= MAX_AUTHORS) continue;
      writer = await canPush(login);
      checked.set(login, writer);
    }
    if (!writer) continue;
    kept.push({
      ...(comment.id === undefined ? {} : { id: comment.id }),
      author: login,
      createdAt: comment.created_at,
      ...(comment.updated_at === undefined ? {} : { updatedAt: comment.updated_at }),
      body: truncateHead(comment.body ?? "", MAX_COMMENT_CHARS),
    });
  }
  return kept.reverse();
}

/**
 * Loads the direction issue as it is now, for a `plan` run, or why the run should not plan it:
 * it must be an open issue, not a pull request, whose `plan: run` a writer added
 * (`checkLabeler()`). Creates any missing plan label. The workflow removes `plan: run` in a
 * step of its own, so that a retry of this one still finds it.
 */
export async function loadDirection(
  github: Octokit,
  ref: RepoRef,
  trigger: LabelTrigger,
): Promise<{ skip: string } | { refuse: string } | { direction: Direction; labeled: Labeled }> {
  const { data: issue } = await github.rest.issues.get({ ...ref, issue_number: trigger.issue });
  if (issue.pull_request) return { skip: "it is a pull request" };
  if (issue.state !== "open") return { skip: "the issue is closed" };
  const checked = await checkLabeler(github, ref, trigger, labelNames(issue.labels));
  if (!("labeled" in checked)) return checked;
  return { labeled: checked.labeled, direction: await readDirection(github, ref, issue) };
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
  return {
    number: issue.number,
    url: issue.html_url,
    title: issue.title,
    author: issue.user?.login ?? "ghost",
    body: truncateHead(body, MAX_BODY_CHARS),
    comments: await writersComments(comments, (login) => hasWriteAccess(github, ref, login)),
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
