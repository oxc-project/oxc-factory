/** The Worker's entry: the website, the clock, and the classes Cloudflare runs. */
import { repoStub } from "./core/stubs.ts";
import app, { repos } from "./web/app.tsx";

export { Egress } from "./core/egress.ts";
export { Repo } from "./core/repo.ts";
export { Runner } from "./core/runner.ts";
export { RunWorkflow } from "./core/workflow.ts";

export default {
  fetch: app.fetch,
  async scheduled(_, env) {
    await Promise.all(repos(env).map((repo) => repoStub(env, repo).tick()));
  },
} satisfies ExportedHandler<Env>;
