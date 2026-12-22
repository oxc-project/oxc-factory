import { defineDurableObject } from "void/durable";
import { TriageAgent } from "../src/factory.ts";

/** The factory's `TriageAgent`, bound as `TRIAGE_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "triage-agent", class: TriageAgent });
