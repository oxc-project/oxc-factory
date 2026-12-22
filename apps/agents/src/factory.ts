/**
 * The factory, as this Void app runs it: every agent's sandbox is the platform's
 * (`useVoidSandboxes()`), registered here before any agent reads one. Every file in
 * `durable-objects/`, `workflows/`, `routes/` and `crons/` imports the factory through this
 * module, so the registration runs in whichever of them the Worker loads first.
 */
import { deleteSandboxSnapshot, getSandbox } from "void/sandbox";
import { useVoidSandboxes } from "factory/void-sandbox";

useVoidSandboxes({
  getSandbox: (id, options) => getSandbox(id, options),
  deleteSnapshot: (id) => deleteSandboxSnapshot(id),
});

export { default } from "factory/worker";
export * from "factory/worker";
