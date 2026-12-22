import { defineDurableObject } from "void/durable";
import { RunLog } from "../src/runs.ts";

/** One per run: the events the factory logged for it (`src/runs.ts`), bound as `RUN_LOG`. */
export default defineDurableObject({ name: "run-log", class: RunLog });
