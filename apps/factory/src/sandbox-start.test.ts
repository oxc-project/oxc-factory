import { describe, expect, it } from "vite-plus/test";
import { SNAPSHOT_MAX_AGE_MS, chooseSandboxSource, shouldSaveSnapshot } from "./sandbox-start.ts";
import type { StoredSnapshot } from "./snapshots.ts";

const NOW = 1_800_000_000_000;
const stored: StoredSnapshot = { id: "snap-1", key: "k1", createdAt: NOW - 1000, size: 1 };

describe("chooseSandboxSource", () => {
  it("restores a current snapshot", () => {
    expect(chooseSandboxSource(stored, "k1", NOW)).toEqual({ from: "snapshot", snapshot: stored });
  });

  it("starts from the image without a snapshot", () => {
    expect(chooseSandboxSource(null, "k1", NOW)).toEqual({ from: "image" });
  });

  it("starts from the image when the image or bootstrap changed", () => {
    expect(chooseSandboxSource(stored, "k2", NOW)).toEqual({ from: "image" });
  });

  it("starts from the image when the snapshot is over a week old", () => {
    const old = { ...stored, createdAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 };
    expect(chooseSandboxSource(old, "k1", NOW)).toEqual({ from: "image" });
    const edge = { ...stored, createdAt: NOW - SNAPSHOT_MAX_AGE_MS };
    expect(chooseSandboxSource(edge, "k1", NOW).from).toBe("snapshot");
  });

  it("ages an environment snapshot by the tools it was built on", () => {
    const built = { ...stored, toolsCreatedAt: NOW - SNAPSHOT_MAX_AGE_MS - 1 };
    expect(chooseSandboxSource(built, "k1", NOW)).toEqual({ from: "image" });
    const fresh = { ...stored, toolsCreatedAt: NOW - 2000 };
    expect(chooseSandboxSource(fresh, "k1", NOW).from).toBe("snapshot");
  });

  it("starts from the image when told to ignore the snapshot", () => {
    expect(chooseSandboxSource(stored, "k1", NOW, { ignoreSnapshot: true })).toEqual({
      from: "image",
    });
  });
});

describe("shouldSaveSnapshot", () => {
  it("saves only a sandbox started from the image", () => {
    expect(shouldSaveSnapshot({ from: "image" })).toBe(true);
    expect(shouldSaveSnapshot({ from: "snapshot", snapshot: stored })).toBe(false);
  });
});
