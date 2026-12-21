/**
 * A repository's stored environment failures, as the sweep reads them. `SnapshotRegistry` keeps
 * one `BuildFailure` per agent class and repository (`environmentSnapshotName()`), so a repository
 * whose setup keeps failing has one record per class that met it. The sweep asks `env:broken` of
 * every record, by t05's rule (`environmentBrokenReport()`: two failures in a row with the same
 * inputs), and files one report: its key names the repository, so every class's broken
 * environment is the same problem.
 *
 * Pure: no Durable Object, no I/O, so it is unit-tested; the sweep's step reads the registry.
 */
import type { BuildFailure } from "../environment.ts";
import { environmentSnapshotName } from "../environment.ts";
import { environmentBrokenReport, type EnvReport } from "../filing/report.ts";
import { AGENT_NAMES } from "../model.ts";

/** The registry names of a repository's stored environment failures, one per agent class. */
export function environmentFailureNames(repo: string): string[] {
  return AGENT_NAMES.map((agent) => environmentSnapshotName(agent, repo));
}

/**
 * The `env:broken` report `failures` file, or null when none of them is two failures in a row.
 * The records are the agent classes' for one repository, so one broken environment is one
 * report, whatever class met it.
 */
export function brokenEnvironmentReport(
  repo: string,
  failures: readonly (BuildFailure | null)[],
): EnvReport | null {
  for (const failure of failures) {
    const report = environmentBrokenReport(repo, failure);
    if (report !== null) return report;
  }
  return null;
}
