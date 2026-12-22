import { defineWorkflowEntrypoint } from "void/workflows";
import { RebaseWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `rebase` Workflow, bound as `WORKFLOW_REBASE`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("rebase", RebaseWorkflow) });
