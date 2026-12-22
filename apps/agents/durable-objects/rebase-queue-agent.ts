import { defineDurableObject } from "void/durable";
import { RebaseQueueAgent } from "../src/factory.ts";

/** The factory's `RebaseQueueAgent`, bound as `REBASE_QUEUE_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "rebase-queue-agent", class: RebaseQueueAgent });
