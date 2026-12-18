/**
 * What the queue tests share: the fake repository they start from, and the reads they make of a
 * run and of a queue's Durable Object that the queue's own answer does not show.
 *
 * The queues start their runs themselves, through the real Workflow bindings, and a test watches
 * them through the Workflows API (`runStatus()`, `waitForRunStatus()`) rather than opening them
 * for introspection: no test scripts a step, so what runs is what production runs.
 */
import { env } from "cloudflare:workers";
import { fakeGitHub } from "../fakes/github.ts";

/**
 * The first repository the test Worker's list bindings name (`TARGET_REPO`, `TRIAGE_REPO`,
 * `REBASE_REPO`, ...): every one of them lists it first, and the factory's own is the first
 * `TARGET_REPO` lists.
 */
export const REPO = "oxc-project/oxc-factory";

/**
 * The second repository those bindings list. The fake GitHub serves one repository at a time, so
 * a test that works on it re-seeds the fake with it first (`seedRepository()`).
 */
export const SECOND_REPO = "oxc-project/oxc";

/** The statuses a Workflow instance has while it may still report, as `run-queue.ts` reads them. */
const ACTIVE_STATUSES = ["queued", "running", "paused", "waiting", "waitingForPause"];

/**
 * Seeds the repository the queues work on: its default branch and one commit on it, and who can
 * push to it. `maintainer` can, `outsider` cannot.
 */
export async function seedRepository(): Promise<string> {
  const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
  github.seedPermission("maintainer", "admin");
  github.seedPermission("outsider", "read");
  const head = await github.seedCommit({
    message: "Seed the repository",
    files: { "AGENTS.md": "# Agents\n" },
  });
  github.seedBranch("main", head);
  return head;
}

/** The Workflow binding the Worker has under `name`, e.g. "PLAN_WORKFLOW". */
function workflowBinding(name: string): Workflow<unknown> {
  const binding = (env as unknown as Record<string, Workflow<unknown> | undefined>)[name];
  if (binding === undefined) throw new Error(`The Worker has no Workflow binding named ${name}.`);
  return binding;
}

/**
 * The status of run `id` of `workflow`, or null when the Workflows API has no such instance: a
 * run the queue never started is not there at all.
 */
export async function runStatus(workflow: string, id: string): Promise<string | null> {
  try {
    const { status } = await (await workflowBinding(workflow).get(id)).status();
    return status;
  } catch {
    return null;
  }
}

/** Whether the Workflows API still reports run `id` of `workflow` as one that may report. */
export async function runIsActive(workflow: string, id: string): Promise<boolean> {
  const status = await runStatus(workflow, id);
  return status !== null && ACTIVE_STATUSES.includes(status);
}

/**
 * Waits until run `id` of `workflow` reaches `status`, for at most `timeoutMs`: a run the queue
 * started runs on its own, so a test can only look at where it got to.
 */
export async function waitForRunStatus(
  workflow: string,
  id: string,
  status: string,
  timeoutMs = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let seen: string | null = null;
  while (Date.now() < deadline) {
    seen = await runStatus(workflow, id);
    if (seen === status) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Run ${id} of ${workflow} is ${seen ?? "gone"}, not ${status}.`);
}

/**
 * Waits until the fake GitHub has been asked for `url`, then lets that call settle: a run the
 * queue started makes its own GitHub calls, and in this isolate the runtime refuses I/O an object
 * created in another request's context, so a call the test or the queue makes must not overlap
 * one of the run's. A step that fails waits out its retry (`GITHUB_RETRY`: 10 seconds), so the
 * run is then quiet for the rest of the test.
 */
export async function waitForGitHub(url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (fakeGitHub().requests.some((request) => request.url === url)) {
      // The step's failure and the retry the engine schedules for it are the same turn.
      await new Promise((resolve) => setTimeout(resolve, 500));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Nothing asked the fake GitHub for ${url}.`);
}

/** Stops run `id` of `workflow`, unless it already ended: a test must not leave one running. */
export async function terminateRun(workflow: string, id: string): Promise<void> {
  const status = await runStatus(workflow, id);
  if (status === null || ["complete", "errored", "terminated"].includes(status)) return;
  await (await workflowBinding(workflow).get(id)).terminate();
}
