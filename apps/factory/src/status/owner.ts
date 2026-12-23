/**
 * The owner of a status comment: one agent per comment — the plan agent on an issue, the review
 * agent on a pull request — that alone renders it and writes it. The other agents send the owner
 * their run boundaries (`recordStatusEvent()`), which it keeps in its Durable Object with no GitHub
 * client and no step result; a Workflow step then calls `writeStatusComment()`, which renders the
 * latest state, writes it, and writes again when another agent recorded a boundary while its fetch
 * to GitHub was out. The owner only reads that state, so a step hands it the agent as its
 * `StatusReader` (`statusState()`), never the storage. Rules: [AGENTS.md](AGENTS.md).
 */
import { findOwn, type OwnLogins } from "../app-logins.ts";
import type { IssueComment, Octokit, RepoRef } from "../github.ts";
import { describeError, log } from "../log.ts";
import { statusMarker, type StatusInput } from "../plan/report.ts";
import { liveStatus } from "../plan/webhook.ts";
import {
  EMPTY_STATUS,
  applyEvent,
  stateVersion,
  type StatusEvent,
  type StatusState,
} from "./events.ts";
import type { StatusOwnerRef } from "./links.ts";
import {
  MINIMIZE_TESTS,
  minimizableComments,
  minimizeComments,
  type MinimizeTest,
  type StatusComment,
  type MinimizeRequest,
} from "./minimize.ts";
import { composeStatusComment, renderStatusComment, type StatusNow } from "./render.ts";

/** How many times one write may render and write, so the last writer never leaves the comment behind. */
export const STATUS_WRITES = 3;

/** The key the owner keeps its event state under, in its Durable Object's storage. */
const STATE_KEY = "status:state";

/**
 * The storage the owner keeps its state in: its Durable Object's, with the object's own
 * `blockConcurrencyWhile` beside it, so two agents recording at once keep both boundaries.
 */
export interface StatusStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * What the owner reads its state from: the agent that holds it (`QueuedSandboxAgent.statusState()`
 * in `run-queue.ts`). The owner only reads, so a step hands it the agent, never the storage.
 */
export interface StatusReader {
  statusState(): Promise<StatusState>;
}

/** The state the storage holds, as an owner reads it (`readStatusState()`). */
export async function readStatusState(store: StatusStore): Promise<StatusState> {
  return (await store.get<StatusState>(STATE_KEY)) ?? EMPTY_STATUS;
}

/** A status comment this owner wrote, as GitHub answers. */
export interface StatusCommentWritten {
  id: number;
  url: string;
}

/**
 * The GitHub calls one write makes, so the write loop is unit-tested with no client. The real one
 * is `githubStatusComments()`, built in the step that writes.
 */
export interface StatusComments {
  /** The issue's or pull request's comments, as `issues.listComments` returns them. */
  list(): Promise<readonly StatusComment[]>;
  create(body: string): Promise<StatusCommentWritten>;
  update(id: number, body: string): Promise<StatusCommentWritten>;
  /** Deletes one of the current App's own comments: a second status comment (`#settle()`). */
  remove(id: number): Promise<void>;
  /** Minimizes comments `nodeIds` name as outdated (`minimize.ts`), and answers how many. */
  minimize(nodeIds: readonly string[]): Promise<number>;
}

/** What one write renders the comment from. */
export interface StatusWriteInput {
  /**
   * The board at the revision the comment shows, as `renderStatus()` takes it; null for a pull
   * request's owner, which has no board, and for the notice below.
   */
  status: StatusInput | null;
  /**
   * The body that replaces the board when there is no usable board to show: a failed run's notice
   * (`renderStatusFailed()`), which the sections sit above like a board's own comment. An issue's
   * owner writes it when `status` is null, and a write of neither is skipped, never an error.
   */
  notice?: string | null;
  /** The website's base URL (`websiteUrl()`), or null when the deployment sets none. */
  website: string | null;
  /** What the Now line says; the state's newest run says it when this is absent. */
  now?: StatusNow | null;
}

/** What one write did: the comment it left, how many writes it took, and what it minimized. */
export interface StatusWriteResult extends StatusCommentWritten {
  writes: number;
  minimized: number;
}

/**
 * The marker of the comment an owner keeps, by which every write finds it again: the plan agent's
 * status marker on an issue, and a pull request's own on a pull request.
 */
export function statusCommentMarker(ref: StatusOwnerRef): string {
  return ref.kind === "issue"
    ? statusMarker(ref.number)
    : `<!-- oxc-factory:pr-status pr=${ref.number} -->`;
}

/**
 * Records one run boundary in the owner's storage and answers the state it leaves. It needs the
 * Durable Object's storage alone, no GitHub client and no step result: the run queue and
 * `enqueue()` call it outside any Workflow step (t05, t06), and a caller in a step never returns
 * what this answers. Two records at once are serialized by the object's `blockConcurrencyWhile`,
 * so neither boundary is lost.
 */
export async function recordStatusEvent(
  store: StatusStore,
  event: StatusEvent,
): Promise<StatusState> {
  return store.blockConcurrencyWhile(async () => {
    const state = applyEvent(await store.get<StatusState>(STATE_KEY), event);
    await store.put(STATE_KEY, state);
    return state;
  });
}

/**
 * The owner of `ref`'s status comment. It lives in the agent the deployment already binds, so it
 * needs no binding of its own; `comments`, `own`, `botLogin` and `open` come from the step that
 * writes, which read the issue or pull request live.
 */
export class StatusOwner {
  constructor(
    private readonly reader: StatusReader,
    private readonly ref: StatusOwnerRef,
    private readonly comments: StatusComments,
    private readonly own: OwnLogins,
    private readonly botLogin: string,
    private readonly open: boolean,
    /** The tests of the comments this owner stopped writing (`MINIMIZE_TESTS` by default). */
    private readonly tests: readonly MinimizeTest[] = MINIMIZE_TESTS,
  ) {}

  /** The marker of the comment this owner keeps. */
  marker(): string {
    return statusCommentMarker(this.ref);
  }

  /** The state the owner was told of so far. */
  async state(): Promise<StatusState> {
    return await this.reader.statusState();
  }

  /**
   * The comment's body: the owner's sections above the board on an issue, and above this owner's
   * own marker on a pull request, by which the next write finds the comment again.
   */
  #render(input: StatusWriteInput, state: StatusState): string {
    const sections = {
      owner: this.ref,
      state,
      website: input.website,
      sha: input.status?.sha ?? null,
      now: input.now ?? null,
    };
    if (this.ref.kind === "pull-request") return composeStatusComment(sections, this.marker());
    if (input.status === null) {
      const notice = input.notice ?? null;
      // No board and no notice: an event alone never creates a status comment on an issue, so the
      // write is skipped, not an error.
      if (notice === null) return "";
      return composeStatusComment(sections, notice);
    }
    return renderStatusComment({ ...sections, status: input.status });
  }

  /**
   * The owner's write step: renders the latest state, writes the comment, and writes again while
   * another agent recorded a boundary during the write, at most `STATUS_WRITES` times. A GitHub
   * error is thrown, so the caller's step fails and is retried, and its retry writes again.
   */
  async writeStatusComment(input: StatusWriteInput): Promise<StatusWriteResult> {
    let state = await this.state();
    let writes = 0;
    let minimized = 0;
    let written: StatusCommentWritten = { id: 0, url: "" };
    for (let round = 0; round < STATUS_WRITES; round++) {
      const body = this.#render(input, state);
      // Nothing to show: no board and no notice, so the comment is left as it is.
      if (body === "") return { ...written, writes, minimized };
      const result = await this.#write(body);
      written = { id: result.id, url: result.url };
      minimized += result.minimized;
      writes++;
      // The write listed the comments and posted, so another agent may have recorded a boundary
      // while it was out: read the state again, and render again when it moved.
      const again = await this.state();
      if (stateVersion(again) === stateVersion(state)) break;
      state = again;
    }
    return { ...written, writes, minimized };
  }

  /**
   * One write: the issue's comments once, the live comment edited when the current App wrote it,
   * else a new one posted beside a former App's (an App cannot edit another App's comment), then
   * the dead comments minimized (`minimize.ts`). A GitHub error is
   * thrown, but for minimizing's, which is logged.
   */
  async #write(body: string): Promise<StatusCommentWritten & { minimized: number }> {
    const comments = await this.comments.list();
    // The live status comment: the current App's first, a former App's until the current App has
    // written its own (`findOwn()`, `liveStatus()`).
    const live =
      this.ref.kind === "issue"
        ? liveStatus(comments, this.own, this.ref.number)
        : findOwn(
            comments,
            this.own,
            (comment) => comment.user?.login,
            (comment) => (comment.body ?? "").includes(this.marker()),
          );
    const mine = live !== null && live.user?.login === this.botLogin ? live : null;
    const posted =
      mine === null ? await this.comments.create(body) : await this.comments.update(mine.id, body);
    const written =
      mine === null && this.ref.kind === "pull-request" ? await this.#settle(posted, body) : posted;
    const request: MinimizeRequest = {
      comments,
      own: this.own,
      tests: this.tests,
      keep: written.id,
      open: this.open,
    };
    // Best effort: hiding an old comment is a courtesy, and GitHub may refuse a former App's, so a
    // failure never fails the write, whose caller goes on to labels and asks.
    const minimized = await this.comments
      .minimize(minimizableComments(request))
      .catch((error: unknown) => {
        log("status-minimize-failed", { ...describeError(error) }, "warn");
        return 0;
      });
    return { ...written, minimized };
  }

  /**
   * One comment where two writers may have posted the first at the same time: the review run and the
   * advance of the build that handed the pull request over both find none. Each reads the comments
   * again after it posted; the oldest stays, and the writer of a newer one deletes its own and edits
   * the oldest, as the Builds comment settles.
   */
  async #settle(posted: StatusCommentWritten, body: string): Promise<StatusCommentWritten> {
    const older = (await this.comments.list())
      .filter(
        (comment) =>
          comment.id < posted.id &&
          comment.user?.login === this.botLogin &&
          (comment.body ?? "").includes(this.marker()),
      )
      .map((comment) => comment.id);
    if (older.length === 0) return posted;
    await this.comments.remove(posted.id);
    return await this.comments.update(Math.min(...older), body);
  }
}

/** The parts of an issue comment the owner reads. */
function statusCommentOf(comment: IssueComment): StatusComment {
  return {
    id: comment.id,
    node_id: comment.node_id,
    body: comment.body ?? null,
    user:
      comment.user === null || comment.user === undefined ? null : { login: comment.user.login },
  };
}

/** What GitHub answered to a comment it created or edited. */
function written(answer: { data: { id: number; html_url: string } }): StatusCommentWritten {
  return { id: answer.data.id, url: answer.data.html_url };
}

/** The owner's GitHub calls, made with the App's client in the step that writes. */
export function githubStatusComments(
  github: Octokit,
  ref: RepoRef,
  number: number,
): StatusComments {
  return {
    list: async () => {
      const comments: IssueComment[] = await github.paginate(github.rest.issues.listComments, {
        ...ref,
        issue_number: number,
        per_page: 100,
      });
      return comments.map(statusCommentOf);
    },
    create: async (body) =>
      written(await github.rest.issues.createComment({ ...ref, issue_number: number, body })),
    update: async (id, body) =>
      written(await github.rest.issues.updateComment({ ...ref, comment_id: id, body })),
    remove: async (id) => {
      await github.rest.issues.deleteComment({ ...ref, comment_id: id });
    },
    minimize: (nodeIds) => minimizeComments(github, nodeIds),
  };
}
