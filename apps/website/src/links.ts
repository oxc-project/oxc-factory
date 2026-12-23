/**
 * The website's link forms, in one place: a run page, a board page, and one task's brief on its
 * board. The factory's comments write the same paths (`apps/factory/src/filing/text.ts`, and the
 * plan status comment), and one deployment serves every repository of the factory's owner, so a
 * board link always names its repository: `/plans/<owner>/<repository>/<issue>`, never
 * `/plans/<issue>`, which redirects to the factory's own board (#351).
 *
 * Pure, so it is unit-tested (`links.test.ts`, with a fake run of another served repository).
 */

/**
 * `/agents/<agent>/runs/<runId>`: a run's page. A run id resolves whichever repository it ran in,
 * since a workflow's instances are read by id (`server/run-data.ts`), so a link the factory writes
 * for one repository's run opens on the page that serves them all.
 */
export function runPath(agent: string, runId: string): string {
  return `/agents/${encodeURIComponent(agent)}/runs/${encodeURIComponent(runId)}`;
}

/** `/plans/<owner>/<repository>/<issue>`: a board's page, which reads that repository's board. */
export function boardPath(repository: string, issue: number): string {
  const [owner = "", name = ""] = repository.split("/");
  return `/plans/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${issue}`;
}

/** `<boardPath>#tNN`: one task's brief on its board, where the page gives the task that id. */
export function briefPath(repository: string, issue: number, taskId: string): string {
  return `${boardPath(repository, issue)}#${encodeURIComponent(taskId)}`;
}
