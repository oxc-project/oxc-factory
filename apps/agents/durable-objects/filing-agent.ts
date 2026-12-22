import { defineDurableObject } from "void/durable";
import { FilingAgent } from "../src/factory.ts";

/** The factory's `FilingAgent`, bound as `FILING_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "filing-agent", class: FilingAgent });
