import { defineDurableObject } from "void/durable";
import { PlanAgent } from "../src/factory.ts";

/** The factory's `PlanAgent`, bound as `PLAN_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "plan-agent", class: PlanAgent });
