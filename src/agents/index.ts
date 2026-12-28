import type { AgentDef } from "../core/agent.ts";
import type { AgentName } from "../core/types.ts";
import { build } from "./build.ts";
import { captain } from "./captain.ts";
import { environment } from "./environment.ts";
import { plan } from "./plan.ts";
import { rebase } from "./rebase.ts";
import { review } from "./review.ts";
import { scout } from "./scout.ts";
import { triage } from "./triage.ts";
import { verify } from "./verify.ts";

const agents: Record<AgentName, AgentDef> = {
  environment,
  triage,
  plan,
  verify,
  build,
  review,
  rebase,
  scout,
  captain,
};
export const agentFor = (name: AgentName): AgentDef => agents[name];
