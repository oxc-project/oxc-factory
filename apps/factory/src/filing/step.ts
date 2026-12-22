/**
 * The one place a Workflow step files a report, end to end: it asks the repository's filing object
 * (`./agent.ts`) for a decision, reads the live state that decision needs, writes what it says,
 * and reports the issue number back — all inside the caller's own `step.do`, so a retry repeats
 * the whole of it and adds nothing.
 *
 * The weekly dependency upgrade's issue (#208) is filed here too, by `fileWeeklyUpgrade()`, in the
 * file-issue step of the `weekly` Workflow (`./weekly-workflow.ts`), which the cron and `POST /run`
 * start. The week keys it and its marker adopts it, as for every other filing, so a retried step
 * or a re-delivered cron adds nothing.
 *
 * Every other step calls `fileReport()` and adds no GitHub write of its own: the advance's
 * mark-failed and the review's post-incomplete (t04), the sweep's finds (t06, t07), the plan's
 * (t08) and the queue's commands (t12). The credentials are the step's: this module never creates
 * a token, and the object it asks holds none.
 *
 * Before every create it lists the App's own open `factory: self-filed` issues (by `creator`)
 * and adopts one whose hashed marker matches the report's key: that is how a lost record, or a
 * step that died after the create, finds the issue it made instead of filing a second one. Only
 * open issues count, so the key's closed issue — the one this open replaces — is never adopted
 * again. A match counts only when its author is the App and it carries the label; the search is
 * never a full-text one.
 *
 * The day's note of a comment or a reopen is recorded through `filing.filed()` once the write
 * succeeded, so a write that fails is tried again rather than counted as done.
 *
 * A report of a kind that groups (`./group.ts`) may join its cause's open issue instead: the step
 * edits that issue's title and run list from the group's record (`syncGroup()`), never comments,
 * and only while it holds the group's lease. It edits again while members joined after the body it
 * wrote, so the last edit lists every member; a caller that finds the lease held writes nothing,
 * since the holder's next edit lists it.
 */
import { isOwnLogin, type OwnLogins } from "../app-logins.ts";
import { filingAgent } from "../agents.ts";
import type { RepositoryConfig } from "../environment.ts";
import { ensureLabels, httpStatus, parseRepo, type Octokit, type RepoRef } from "../github.ts";
import { log } from "../log.ts";
import { parseFactoryModels } from "../model.ts";
import { factoryRepository } from "../served.ts";
import type { FilingCaller, FilingDecision, KeyedIssue } from "./decide.ts";
import { groupCause, type GroupIssueRead } from "./group.ts";
import { hasSelfFiledLabel, SELF_FILED, SELF_FILED_LABEL } from "./labels.ts";
import { isLogReport, reportKey, reportRun, type IssueFacts, type Report } from "./report.ts";
import { groupBody, groupTitle, hasFiledMarker, repeatComment, repeatMarker } from "./text.ts";
import { weekBody, weekKey, weekTitle } from "./weekly.ts";

/** What a step gives the helper: its own client, the report, and what the repository asks for. */
export interface FilingStepInput {
  env: Env;
  /** The App's client, connected in the step that calls this (`connectApp()`). */
  github: Octokit;
  /** The App's login (`<slug>[bot]`): the only author whose repeat comment the helper edits. */
  botLogin: string;
  /**
   * Every login whose issues are the factory's own (`connectApp()`: the current App's and any
   * former App's), for telling the App's own issues from people's.
   */
  ownLogins: OwnLogins;
  report: Report;
  /**
   * The repository's config (`readRepositoryConfig()`): `agents.self_filing` decides the three
   * kinds that open in this repository, and the factory's own kinds write only in its own.
   */
  config: RepositoryConfig;
  /** The caller: its run and the step's name. */
  caller: FilingCaller;
  /** The step's clock, in epoch milliseconds; now by default. */
  now?: number;
  /** The website's URL (`WEBSITE_URL`), for the body's link. */
  website?: string | null;
}

/**
 * The models `FACTORY_MODELS` names (`parseFactoryModels()`), which a log report's body writes as
 * they are; a model it does not name is `another model`. Empty when the binding is absent or
 * invalid. Read for the logs' kinds alone, which are the only reports that name a model.
 */
function allowedModels(env: Env): readonly string[] {
  const parsed = parseFactoryModels(env.FACTORY_MODELS);
  return parsed.ok ? parsed.models.allow : [];
}

/**
 * What the helper did: the decision (null for a `main`, `env` or `idle` report in a repository
 * with `agents.self_filing` off), and the issue the report is on.
 */
export interface FilingStepResult {
  decision: FilingDecision | null;
  /**
   * The issue the report is filed, commented on or listed in, once it is known; null for a record,
   * a wait, or a join whose group's issue another caller is still opening.
   */
  issue: number | null;
}

/** How many times one step edits a group's run list before it leaves the rest to the next. */
export const MAX_GROUP_SYNC_ROUNDS = 5;

/**
 * Files `input.report`, and answers the decision and the issue. Every report is read and asked:
 * the object's decision (`filingDecision()`) is what writes nothing for a `main`, `env` or `idle`
 * report in a repository with `agents.self_filing` off (`RepositoryConfig.agents.self_filing`,
 * off by default), while the factory's own kinds file in its own repository whatever it says.
 */
export async function fileReport(input: FilingStepInput): Promise<FilingStepResult> {
  const { report, github, botLogin, ownLogins } = input;
  const now = input.now ?? Date.now();
  const key = reportKey(report);
  // The run a report names is stored in the factory's own filing object, one entry for every
  // repository, whatever this report decides: a later log check counts no run that already
  // reported (`storedRuns()`). The logs' kinds name no run, so they store none.
  const run = reportRun(report);
  if (run !== null) {
    await filingAgent(input.env, factoryRepository(input.env)).storeRun(run, now);
  }
  const filing = filingAgent(input.env, report.repo);
  const recorded = await filing.keyed(key);
  const keyed = recorded === null ? null : await readKeyed(github, recorded.repo, recorded.issue);
  const own = await readOwnIssue(github, report, ownLogins);
  const cause = groupCause(report);
  const group = cause === null ? null : await filing.group(cause);
  const groupIssue: GroupIssueRead | null =
    group === null || group.issue === null
      ? null
      : {
          issue: group.issue,
          open: (await readKeyed(github, group.repo, group.issue))?.open ?? null,
        };
  const answer = await filing.decide({
    report,
    config: input.config,
    keyed,
    own,
    caller: input.caller,
    now,
    website: input.website ?? undefined,
    models: isLogReport(report) ? allowedModels(input.env) : undefined,
    groupIssue,
  });
  const decision = answer.decision;
  if (decision === null) return { decision: null, issue: null };
  log("self-filed", {
    runId: input.caller.run,
    step: input.caller.step,
    repo: report.repo,
    kind: report.kind,
    action: decision.action,
  });
  switch (decision.action) {
    case "open": {
      const ref = parseRepo(decision.repo);
      const opened = decision.group;
      const markers = opened === undefined ? [key] : [opened.id, key];
      const adopted = await adoptedIssue(github, ref, ownLogins, markers);
      let number = adopted;
      if (number === null) {
        await ensureLabels(github, ref, await repositoryLabels(github, ref), [SELF_FILED]);
        const { data } = await github.rest.issues.create({
          ...ref,
          title: decision.title,
          body: decision.body,
          labels: [SELF_FILED_LABEL],
        });
        number = data.number;
      }
      // An adopted issue already holds this report: a lost record, or a step that died after the
      // create.
      const filed = await filing.filed({
        key,
        repo: decision.repo,
        issue: number,
        group: opened,
        caller: input.caller,
        now,
        keys: decision.keys,
        firstCheck: decision.firstCheck,
      });
      if (opened !== undefined && (filed.resync || adopted !== null)) {
        await syncGroup({ ...input, now }, filing, opened.cause, opened.id);
      }
      return { decision, issue: number };
    }
    case "join": {
      if (decision.sync && cause !== null) {
        const id = (await filing.group(cause))?.id;
        if (id !== undefined) await syncGroup({ ...input, now }, filing, cause, id);
      }
      return { decision, issue: decision.issue };
    }
    case "comment":
      await writeRepeat(github, botLogin, decision.repo, decision.issue, key, now);
      await filing.filed({ key, repo: decision.repo, issue: decision.issue, noted: now });
      return { decision, issue: decision.issue };
    case "reopen":
      await github.rest.issues.update({
        ...parseRepo(decision.repo),
        issue_number: decision.issue,
        state: "open",
        state_reason: "reopened",
      });
      await writeRepeat(github, botLogin, decision.repo, decision.issue, key, now);
      await filing.filed({ key, repo: decision.repo, issue: decision.issue, noted: now });
      return { decision, issue: decision.issue };
    case "record":
    case "wait":
      return { decision, issue: null };
  }
}

/** What the weekly upgrade's filing needs: its own client, the repository, and the week. */
export interface WeeklyStepInput {
  env: Env;
  /** The step's own client: the `weekly` run's file-issue step connects it (`connectApp()`). */
  github: Octokit;
  /**
   * Every login whose issues are the factory's own (`connectApp()`: the current App's and any
   * former App's), for telling the App's own issues from people's.
   */
  ownLogins: OwnLogins;
  /** The repository the week's issue is filed in: the one the upgrade runs in. */
  repo: string;
  /** The week's date, `YYYY-MM-DD`, which the issue's title and body name. */
  week: string;
  /** The website's URL (`WEBSITE_URL`), for the body's link. */
  website?: string | null;
}

/**
 * Files the week's dependency upgrade issue in `repo`, or finds the one already filed: keyed by
 * the week in the filing record (`FilingAgent.keyed()`), and adopted by its marker when the
 * record is lost or its issue is gone. The `weekly` Workflow's file-issue step calls this, with the
 * client it connected, before it enqueues the plan run the issue names (`./weekly-workflow.ts`);
 * it finds the issue before it creates one, so a retried step adds nothing. The issue is labelled
 * `factory: self-filed`, as every issue the factory files is, but `decide()` is never asked,
 * since the weekly upgrade is not a problem report (#208).
 * Returns the issue's number, open or closed: a closed week's issue is never filed again.
 */
export async function fileWeeklyUpgrade(input: WeeklyStepInput): Promise<number> {
  const key = weekKey(input.week);
  const filing = filingAgent(input.env, input.repo);
  const recorded = await filing.keyed(key);
  if (
    recorded !== null &&
    (await readKeyed(input.github, recorded.repo, recorded.issue)) !== null
  ) {
    return recorded.issue;
  }
  const ref = parseRepo(input.repo);
  const adopted = await adoptedIssue(input.github, ref, input.ownLogins, [key]);
  if (adopted !== null) {
    await filing.filed({ key, repo: input.repo, issue: adopted });
    return adopted;
  }
  await ensureLabels(input.github, ref, await repositoryLabels(input.github, ref), [SELF_FILED]);
  const { data } = await input.github.rest.issues.create({
    ...ref,
    title: weekTitle(input.week),
    body: weekBody(input.week, { website: input.website ?? undefined }),
    labels: [SELF_FILED_LABEL],
  });
  await filing.filed({ key, repo: input.repo, issue: data.number });
  log("weekly-filed", { repo: input.repo, week: input.week, issue: data.number });
  return data.number;
}

/** The repository's label names, as `ensureLabels()` takes them. */
async function repositoryLabels(github: Octokit, ref: RepoRef): Promise<string[]> {
  const labels = await github.paginate(github.rest.issues.listLabelsForRepo, {
    ...ref,
    per_page: 100,
  });
  return labels.map((label) => label.name);
}

/**
 * Writes the group's issue from its record: its title and its run list, while `input.caller`
 * holds the group's lease (`FilingAgent.groupSnapshot()`), and again while members joined after
 * the body it wrote (`groupSynced()`), at most `MAX_GROUP_SYNC_ROUNDS` times. An edit, never a
 * comment. A caller that does not hold the lease writes nothing: the holder's edit lists it.
 */
async function syncGroup(
  input: FilingStepInput & { now: number },
  filing: ReturnType<typeof filingAgent>,
  cause: string,
  id: string,
): Promise<void> {
  const website = input.website ?? undefined;
  for (let round = 0; round < MAX_GROUP_SYNC_ROUNDS; round++) {
    const group = await filing.groupSnapshot({ cause, id, caller: input.caller, now: input.now });
    if (group === null || group.issue === null) return;
    await input.github.rest.issues.update({
      ...parseRepo(group.repo),
      issue_number: group.issue,
      title: groupTitle(group, group.repo),
      body: groupBody(group, { website, filedIn: group.repo }),
    });
    log("self-filed-group", {
      runId: input.caller.run,
      step: input.caller.step,
      repo: group.repo,
      issue: group.issue,
      count: group.count,
    });
    if (await filing.groupSynced({ cause, id, caller: input.caller, shown: group.count })) return;
  }
}

/**
 * The open issue one of `keys` already filed: the App's own (the current App's first, then each
 * former App's, `own`), labelled, holding a key's marker; else null. Only open issues count: the
 * key's recorded issue, when the decision replaced it, is closed and must not be adopted in place
 * of the new one. A group's open passes its group's id first, then the report's own key.
 */
async function adoptedIssue(
  github: Octokit,
  ref: RepoRef,
  own: OwnLogins,
  keys: readonly string[],
): Promise<number | null> {
  for (const login of own) {
    const issues = await github.paginate(github.rest.issues.listForRepo, {
      ...ref,
      state: "open",
      labels: SELF_FILED_LABEL,
      creator: login,
      per_page: 100,
    });
    const match = issues.find(
      (issue) =>
        issue.user?.login === login &&
        hasSelfFiledLabel(
          issue.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))),
        ) &&
        keys.some((key) => hasFiledMarker(issue.body, key)),
    );
    if (match) return match.number;
  }
  return null;
}

/** The key's recorded issue as GitHub has it now, or null when it is gone (404 or 410). */
async function readKeyed(github: Octokit, repo: string, issue: number): Promise<KeyedIssue | null> {
  try {
    const { data } = await github.rest.issues.get({
      ...parseRepo(repo),
      issue_number: issue,
    });
    const open = data.state === "open";
    const closedAt = data.closed_at === null ? null : Date.parse(data.closed_at);
    return {
      repo,
      issue,
      open,
      closedReason: open ? null : closedReasonOf(data.state_reason),
      closedAt: closedAt !== null && Number.isNaN(closedAt) ? null : closedAt,
    };
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/**
 * Whether GitHub answered that the issue is not there: 404 for one that never was (or that the App
 * cannot see), 410 for one that was deleted. Either way the step goes on without it, rather than
 * failing every later filing of the key.
 */
function isGone(error: unknown): boolean {
  const status = httpStatus(error);
  return status === 404 || status === 410;
}

/** GitHub's `state_reason`, as a decision reads it. */
function closedReasonOf(reason: string | null | undefined): KeyedIssue["closedReason"] {
  if (reason === "completed") return "completed";
  if (reason === "not_planned") return "not-planned";
  return reason === null || reason === undefined ? null : "other";
}

/** The issue a report came from, or null for a report with none of its own. */
function ownIssueNumber(report: Report): number | null {
  switch (report.kind) {
    case "build":
    case "plan":
    case "stuck":
    case "command":
      return report.issue;
    case "review":
    case "main":
    case "idle":
    case "env":
    case "errors":
    case "repeat":
    case "warning":
    case "turn":
      return null;
  }
}

/** The report's own issue, as the no-chains rule reads it: its labels, and whether the App wrote it. */
async function readOwnIssue(
  github: Octokit,
  report: Report,
  own: OwnLogins,
): Promise<IssueFacts | null> {
  const number = ownIssueNumber(report);
  if (number === null) return null;
  try {
    const { data } = await github.rest.issues.get({
      ...parseRepo(report.repo),
      issue_number: number,
    });
    return {
      labels: data.labels.map((label) => (typeof label === "string" ? label : (label.name ?? ""))),
      app: isOwnLogin(own, data.user?.login),
    };
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

/**
 * Adds `at` to the one comment a repeat of `key` goes in, creating it the first time: an edit of
 * the comment the App already marked, so a retry writes nothing twice. Only the current App's
 * (`botLogin`): an App cannot edit another App's comment, so after a switch of Apps the current
 * App starts its own beside a former App's. A repeat past
 * `MAX_REPEAT_LINES` leaves the comment as it is: only the day's note records it.
 */
async function writeRepeat(
  github: Octokit,
  botLogin: string,
  repo: string,
  issue: number,
  key: string,
  at: number,
): Promise<void> {
  const ref = parseRepo(repo);
  const marker = repeatMarker(key);
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...ref,
    issue_number: issue,
    per_page: 100,
  });
  const existing = comments.find(
    (comment) => comment.user?.login === botLogin && comment.body?.startsWith(marker),
  );
  const body = repeatComment({ key, current: existing?.body ?? null, at });
  if (body === null || body === existing?.body) return;
  if (existing === undefined) {
    await github.rest.issues.createComment({ ...ref, issue_number: issue, body });
    return;
  }
  await github.rest.issues.updateComment({ ...ref, comment_id: existing.id, body });
}
