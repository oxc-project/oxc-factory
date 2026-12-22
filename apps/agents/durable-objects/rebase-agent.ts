import { defineDurableObject } from "void/durable";
import { RebaseAgent } from "../src/factory.ts";

/** The factory's `RebaseAgent`, bound as `REBASE_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "rebase-agent", class: RebaseAgent });
