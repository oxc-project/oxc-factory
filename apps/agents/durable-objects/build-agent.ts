import { defineDurableObject } from "void/durable";
import { BuildAgent } from "../src/factory.ts";

/** The factory's `BuildAgent`, bound as `BUILD_AGENT` as the factory's code expects. */
export default defineDurableObject({ name: "build-agent", class: BuildAgent });
