import { defineWorkflowEntrypoint } from "void/workflows";
import { BuildWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `build` Workflow, bound as `WORKFLOW_BUILD`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("build", BuildWorkflow) });
