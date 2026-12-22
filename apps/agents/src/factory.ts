/**
 * The factory, as this Void app runs it: every agent's sandbox is the platform's
 * (`useVoidSandboxes()`), and every run's events are recorded (`setLogSink()`), both registered
 * here before any agent runs. Every file in
 * `durable-objects/`, `workflows/`, `routes/` and `crons/` imports the factory through this
 * module, so the registration runs in whichever of them the Worker loads first.
 */
import { deleteSandboxSnapshot, getSandbox } from "void/sandbox";
import { setLogSink } from "factory/log";
import { useVoidSandboxes } from "factory/void-sandbox";
import { recordLogs } from "./runs.ts";

useVoidSandboxes({
  getSandbox: (id, options) => getSandbox(id, options),
  deleteSnapshot: (id) => deleteSandboxSnapshot(id),
});
// The platform keeps no queryable logs, so each run's events are recorded here (`src/runs.ts`).
setLogSink(recordLogs);

export { default } from "factory/worker";
export * from "factory/worker";
