/**
 * The entrypoint of the Workers-runtime tests (`./cloudflare.config.ts`): the production Worker
 * (`../index.ts`), with the six container-backed agent classes declared without containers.
 *
 * The plugin runs a container-backed Durable Object only with a local Docker engine, which these
 * tests do not have. Each agent class below overrides only `SandboxAgent`'s container accessor,
 * which reads `this.ctx.container`: here that is undefined, so a test cannot start a sandbox.
 */
import { BumpAgent as ProductionBumpAgent } from "../bump-deps/agent.ts";
import { BuildAgent as ProductionBuildAgent } from "../build/agent.ts";
import { PlanAgent as ProductionPlanAgent } from "../plan/agent.ts";
import { RebaseAgent as ProductionRebaseAgent } from "../rebase/agent.ts";
import { ReviewAgent as ProductionReviewAgent } from "../review/agent.ts";
import { TriageAgent as ProductionTriageAgent } from "../triage/agent.ts";

export { default } from "../index.ts";
// Everything but the agent classes is the production export: the Workflows, and the plain
// Durable Objects `RebaseQueueAgent` and `SnapshotRegistry`.
export {
  BuildWorkflow,
  BumpDepsWorkflow,
  PlanWorkflow,
  RebaseQueueAgent,
  RebaseWorkflow,
  ReviewWorkflow,
  SnapshotRegistry,
  TriageWorkflow,
} from "../index.ts";

// Each of the six is its production class with only the container accessor overridden; a later
// task returns a fake sandbox from it.
class BumpAgent extends ProductionBumpAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

class TriageAgent extends ProductionTriageAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

class ReviewAgent extends ProductionReviewAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

class PlanAgent extends ProductionPlanAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

class BuildAgent extends ProductionBuildAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

class RebaseAgent extends ProductionRebaseAgent {
  protected override get container(): Container | undefined {
    return super.container;
  }
}

export { BumpAgent, BuildAgent, PlanAgent, RebaseAgent, ReviewAgent, TriageAgent };
