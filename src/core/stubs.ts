/** Typed access to the two Durable Objects. Each one's methods are plain async calls from outside. */
import { getAgentByName } from "agents";
import type { Repo } from "./repo.ts";
import type { Runner } from "./runner.ts";

type Remote<T, K extends keyof T> = {
  [M in K]: T[M] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};
export type RepoStub = Remote<
  Repo,
  "tick" | "spent" | "finished" | "levelFor" | "overview" | "detail" | "run" | "saveSettings"
>;
export type RunnerStub = Remote<Runner, "begin" | "abort" | "log">;
export type StageStub = Remote<
  Runner,
  "prepare" | "gate" | "check" | "act" | "finish" | "cancelSubmission"
>;

export const repoStub = (env: Env, repo: string): RepoStub =>
  env.REPO.get(env.REPO.idFromName(repo)) as unknown as RepoStub;

/** Through the Agents SDK, which gives the agent its name. */
export async function runnerStub(env: Env, run: string): Promise<RunnerStub> {
  return (await getAgentByName(env.RUNNER as never, run)) as unknown as RunnerStub;
}
