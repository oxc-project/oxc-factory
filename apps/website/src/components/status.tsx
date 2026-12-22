import type { InstanceStatus } from "../server/factory-api.ts";

const TONE: Record<string, "ok" | "bad" | "busy" | "idle"> = {
  complete: "ok",
  errored: "bad",
  terminated: "bad",
  running: "busy",
  queued: "busy",
  waiting: "busy",
  waitingForPause: "busy",
  paused: "idle",
  unknown: "idle",
};

export function isActive(status: InstanceStatus): boolean {
  return TONE[status] === "busy";
}

export function StatusBadge({ status }: { status: InstanceStatus }) {
  return <span className={`badge badge-${TONE[status] ?? "idle"}`}>{status}</span>;
}

/** Status of a workflow step from its `success` field. */
export function StepBadge({ success }: { success: boolean | null | undefined }) {
  if (success === true) return <span className="badge badge-ok">ok</span>;
  if (success === false) return <span className="badge badge-bad">failed</span>;
  return <span className="badge badge-busy">running</span>;
}
