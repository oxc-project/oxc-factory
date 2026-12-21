/**
 * The entrypoint of the Workers-runtime tests (`./cloudflare.config.ts`): the production Worker
 * (`../index.ts`), with the six container-backed agent classes declared without containers.
 *
 * The plugin runs a container-backed Durable Object only with a local Docker engine, which these
 * tests do not have. Each agent class below overrides only `SandboxAgent`'s container accessor,
 * which reads `this.ctx.container`: here that is undefined, so the accessor returns the fake
 * sandbox (`./fakes/container.ts`) the tests script.
 */
import { BumpAgent as ProductionBumpAgent } from "../bump-deps/agent.ts";
import { BuildAgent as ProductionBuildAgent } from "../build/agent.ts";
import { CaptainAgent as ProductionCaptainAgent } from "../captain/agent.ts";
import { PlanAgent as ProductionPlanAgent } from "../plan/agent.ts";
import { RebaseAgent as ProductionRebaseAgent } from "../rebase/agent.ts";
import { ReviewAgent as ProductionReviewAgent } from "../review/agent.ts";
import { TriageAgent as ProductionTriageAgent } from "../triage/agent.ts";
import { fakeSandbox } from "./fakes/container.ts";

export { default } from "../index.ts";
// Everything but the agent classes is the production export: the Workflows, and the plain
// Durable Objects `FilingAgent`, `RebaseQueueAgent`, `SnapshotRegistry` and `RunnerCoordinator`.
export {
  BuildWorkflow,
  BumpDepsWorkflow,
  CaptainWorkflow,
  FilingAgent,
  PlanWorkflow,
  RebaseQueueAgent,
  RebaseWorkflow,
  ReviewWorkflow,
  RunnerCoordinator,
  SnapshotRegistry,
  TriageWorkflow,
  WeeklyWorkflow,
} from "../index.ts";

// Each of the six is its production class with only the container accessor overridden: the fake
// sandbox stands in for the container the production class would own.
class BumpAgent extends ProductionBumpAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class TriageAgent extends ProductionTriageAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class ReviewAgent extends ProductionReviewAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class CaptainAgent extends ProductionCaptainAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class PlanAgent extends ProductionPlanAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class BuildAgent extends ProductionBuildAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

class RebaseAgent extends ProductionRebaseAgent {
  protected override get container(): Container | undefined {
    return fakeSandbox();
  }
}

export { BumpAgent, BuildAgent, CaptainAgent, PlanAgent, RebaseAgent, ReviewAgent, TriageAgent };
