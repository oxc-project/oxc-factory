import { defineWorkflowEntrypoint } from "void/workflows";
import { RebaseWorkflow } from "../src/factory.ts";

/** The factory's `rebase` Workflow, bound as `WORKFLOW_REBASE`. */
export default defineWorkflowEntrypoint({ class: RebaseWorkflow });
