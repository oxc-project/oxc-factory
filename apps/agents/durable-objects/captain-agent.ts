import { defineDurableObject } from "void/durable";
import { CaptainAgent } from "../src/factory.ts";

/** The factory's `CaptainAgent`, bound as `CAPTAIN_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "captain-agent", class: CaptainAgent });
