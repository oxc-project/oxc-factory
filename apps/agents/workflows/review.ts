import { defineWorkflowEntrypoint } from "void/workflows";
import { ReviewWorkflow } from "../src/factory.ts";

/** The factory's `review` Workflow, bound as `WORKFLOW_REVIEW`. */
export default defineWorkflowEntrypoint({ class: ReviewWorkflow });
