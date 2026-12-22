import { defineDurableObject } from "void/durable";
import { RunIndex } from "../src/runs.ts";

/** One per Workflow: the runs it started (`src/runs.ts`), bound as `RUN_INDEX`. */
export default defineDurableObject({ name: "run-index", class: RunIndex });
