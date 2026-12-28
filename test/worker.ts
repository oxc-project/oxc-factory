/** The production Worker with its three ways out replaced: GitHub, the model and the container. */
import { Octokit } from "octokit";
import { Hub } from "../src/core/github.ts";
import { Repo as RealRepo } from "../src/core/repo.ts";
import { Runner as RealRunner } from "../src/core/runner.ts";
import type { AgentName } from "../src/core/types.ts";
import { fakeModel } from "./fakes/model.ts";
import { world } from "./fakes/world.ts";

export { default, Egress, RunWorkflow } from "../src/index.ts";

const hub = (repo: string, level: number, record: (skipped: string) => void) => {
  const { github } = world(repo);
  const octokit = new Octokit({
    request: { fetch: github.fetch },
    throttle: { enabled: false },
    retry: { enabled: false },
  });
  return new Hub(repo, octokit as never, "factory-app", level, record);
};

export class Repo extends RealRepo {
  protected override async github(level: number) {
    return hub(this.ctx.id.name!, level, () => {});
  }
  protected override now() {
    return Date.now() + world(this.ctx.id.name!).ahead;
  }
}

export class Runner extends RealRunner {
  get #world() {
    return world(this.ctx.storage.kv.get<{ repo: string }>("params")!.repo);
  }
  protected override container() {
    return this.#world.sandbox.container(this.name) as unknown as Container;
  }
  protected override model() {
    return fakeModel(this.#world, this.name.split("-")[0] as AgentName);
  }
  protected override async github(level: number, record: (skipped: string) => void) {
    return hub(this.ctx.storage.kv.get<{ repo: string }>("params")!.repo, level, record);
  }
}
