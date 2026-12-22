import { defineDurableObject } from "void/durable";
import { RunnerCoordinator } from "../src/factory.ts";

/** The factory's `RunnerCoordinator`, bound as `RUNNER_COORDINATOR` as the factory's code expects. */
export default defineDurableObject({ name: "runner-coordinator", class: RunnerCoordinator });
