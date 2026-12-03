import type { StoredSnapshot } from "./snapshots.ts";

/** Retake the snapshot weekly, so the tools in it stay current. */
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What `prepare()` starts a fresh sandbox from. */
export type SandboxSource = { from: "image" } | { from: "snapshot"; snapshot: StoredSnapshot };

/**
 * Restores the stored snapshot only when the current image and bootstrap produced it (`key`) and
 * it is under a week old. Otherwise the sandbox starts from the image, whose bootstrap installs
 * current tools: restoring an old snapshot would keep its tools, since the bootstrap skips tools
 * that are already there.
 */
export function chooseSandboxSource(
  stored: StoredSnapshot | null,
  key: string,
  now: number,
  options: { ignoreSnapshot?: boolean } = {},
): SandboxSource {
  if (options.ignoreSnapshot || !stored || stored.key !== key) return { from: "image" };
  // An environment snapshot is as old as the tools snapshot it was built on.
  const age = now - Math.min(stored.createdAt, stored.toolsCreatedAt ?? stored.createdAt);
  if (age > SNAPSHOT_MAX_AGE_MS) return { from: "image" };
  return { from: "snapshot", snapshot: stored };
}

/**
 * Whether to snapshot a sandbox that `prepare()` started from `source` and bootstrapped. Only a
 * sandbox started from the image is snapshotted: one restored from a snapshot adds nothing, and
 * one that ran anything but the bootstrap must never become every later run's starting point.
 */
export function shouldSaveSnapshot(source: SandboxSource): boolean {
  return source.from === "image";
}
