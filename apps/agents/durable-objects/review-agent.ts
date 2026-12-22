import { defineDurableObject } from "void/durable";
import { ReviewAgent } from "../src/factory.ts";

/** The factory's `ReviewAgent`, bound as `REVIEW_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "review-agent", class: ReviewAgent });
