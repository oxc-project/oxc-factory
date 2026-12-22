import { defineWorkflowEntrypoint } from "void/workflows";
import { CaptainWorkflow } from "../src/factory.ts";
import { indexed } from "../src/runs.ts";

/** The factory's `captain` Workflow, bound as `WORKFLOW_CAPTAIN`, its runs indexed for the website. */
export default defineWorkflowEntrypoint({ class: indexed("captain", CaptainWorkflow) });
