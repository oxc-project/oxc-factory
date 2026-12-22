import { defineWorkflowEntrypoint } from "void/workflows";
import { ReviewWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `review` Workflow, bound as `WORKFLOW_REVIEW`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("review", ReviewWorkflow) });
