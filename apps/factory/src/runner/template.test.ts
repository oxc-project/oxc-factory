import { describe, expect, it } from "vite-plus/test";
import {
  CACHE_PATHS,
  CARGO_HOME,
  CARGO_REGISTRY,
  CARGO_TARGET_DIR,
  MOUNT_ENV,
  MOUNT_PATHS,
  RELAY_ACTION_PATH,
  RELAY_TAG_PATTERN,
  RELAY_TAG_PREFIX,
  RUNNER_DIAG,
  RUNNER_HOME,
  RUNNER_INTERNAL_PATHS,
  RUNNER_LABELS,
  RUNNER_TEMP,
  RUNNER_WORK,
  RUSTUP_HOME,
  SANDBOX_ACTIONS,
  SANDBOX_BRANCH,
  SANDBOX_ENVIRONMENT,
  SANDBOX_INPUTS,
  SANDBOX_WORKFLOW_PATH,
  isCachePath,
  isMountPath,
  isRelayTag,
  isRunnerInternalPath,
  isRunnerLabel,
  isSandboxAction,
} from "./template.ts";

describe("the sandbox workflow's fixed facts", () => {
  it("pins the file, the branch and the environment", () => {
    expect(SANDBOX_WORKFLOW_PATH).toBe(".github/workflows/factory-sandbox.yml");
    expect(SANDBOX_BRANCH).toBe("factory/sandbox");
    expect(SANDBOX_ENVIRONMENT).toBe("factory-sandbox");
    expect(RELAY_ACTION_PATH).toBe(".github/actions/sandbox-relay");
  });

  it("pins the relay's release tag pattern", () => {
    expect(RELAY_TAG_PATTERN).toBe("sandbox-relay-v*");
    expect(RELAY_TAG_PREFIX).toBe("sandbox-relay-v");
    expect(isRelayTag("sandbox-relay-v1")).toBe(true);
    expect(isRelayTag("sandbox-relay-v1.2.3")).toBe(true);
    // A prefix with no version after it is not a release tag, and neither is another tag.
    expect(isRelayTag(RELAY_TAG_PREFIX)).toBe(false);
    expect(isRelayTag("v1")).toBe(false);
    expect(isRelayTag("sandbox-relay")).toBe(false);
    expect(isRelayTag("release-sandbox-relay-v1")).toBe(false);
  });

  it("allows only the cache halves, and never an action with a post: step", () => {
    expect(SANDBOX_ACTIONS).toEqual(["actions/cache/restore", "actions/cache/save"]);
    expect(isSandboxAction("actions/cache/restore")).toBe(true);
    expect(isSandboxAction("actions/cache/save")).toBe(true);
    // Both declare a post: step, which would run after the relay has ended.
    expect(SANDBOX_ACTIONS).not.toContain("actions/checkout");
    expect(SANDBOX_ACTIONS).not.toContain("actions/setup-node");
    // `actions/cache` itself saves the cache in a post: step.
    expect(isSandboxAction("actions/cache")).toBe(false);
    expect(isSandboxAction("someone/other")).toBe(false);
    expect(isSandboxAction("actions/cache/restore@v4")).toBe(false);
  });

  it("allows only the GitHub-hosted Ubuntu labels", () => {
    expect(RUNNER_LABELS).toEqual(["ubuntu-24.04", "ubuntu-22.04"]);
    expect(isRunnerLabel("ubuntu-24.04")).toBe(true);
    expect(isRunnerLabel("ubuntu-22.04")).toBe(true);
    // `ubuntu-latest` moves, and a larger or self-hosted runner is not the repository's own.
    expect(isRunnerLabel("ubuntu-latest")).toBe(false);
    expect(isRunnerLabel("self-hosted")).toBe(false);
    expect(isRunnerLabel("macos-14")).toBe(false);
    expect(isRunnerLabel("ubuntu-24.04-4-core")).toBe(false);
  });

  it("pins the toolchain and cache directories outside the runner's home", () => {
    expect(RUSTUP_HOME).toBe("/opt/factory-sandbox/toolchain");
    expect(CARGO_HOME).toBe("/opt/factory-sandbox/cargo");
    expect(CARGO_REGISTRY).toBe("/opt/factory-sandbox/cargo/registry");
    expect(CARGO_TARGET_DIR).toBe("/opt/factory-sandbox/target");
    expect(CACHE_PATHS).toEqual([
      "/opt/factory-sandbox/cargo/registry",
      "/opt/factory-sandbox/target",
    ]);
    expect(MOUNT_PATHS).toEqual([
      "/opt/factory-sandbox/toolchain",
      "/opt/factory-sandbox/cargo",
      "/opt/factory-sandbox/target",
    ]);
    expect(MOUNT_ENV).toEqual({
      RUSTUP_HOME: "/opt/factory-sandbox/toolchain",
      CARGO_HOME: "/opt/factory-sandbox/cargo",
      CARGO_TARGET_DIR: "/opt/factory-sandbox/target",
    });
    expect(SANDBOX_INPUTS).toEqual([]);
  });

  it("keeps every fixed directory out of the runner's internal directories", () => {
    expect(RUNNER_HOME).toBe("/home/runner");
    expect(RUNNER_WORK).toBe("/home/runner/work");
    expect(RUNNER_TEMP).toBe("/home/runner/work/_temp");
    expect(RUNNER_DIAG).toBe("/home/runner/actions-runner/_diag");
    expect(RUNNER_INTERNAL_PATHS).toEqual([
      "/home/runner",
      "/home/runner/work",
      "/home/runner/work/_temp",
      "/home/runner/actions-runner/_diag",
    ]);
    for (const path of [...MOUNT_PATHS, ...CACHE_PATHS]) {
      expect(isRunnerInternalPath(path)).toBe(false);
      expect(path.startsWith(`${RUNNER_HOME}/`)).toBe(false);
    }
  });

  it("refuses a mount of a runner-internal path, and any directory that is not fixed", () => {
    expect(isRunnerInternalPath(RUNNER_HOME)).toBe(true);
    expect(isRunnerInternalPath(`${RUNNER_WORK}/oxc-factory/oxc-factory`)).toBe(true);
    expect(isRunnerInternalPath(`${RUNNER_TEMP}/x`)).toBe(true);
    expect(isRunnerInternalPath(`${RUNNER_DIAG}/Runner_1.log`)).toBe(true);
    expect(isRunnerInternalPath(`${RUNNER_HOME}/`)).toBe(true);
    expect(isRunnerInternalPath("/opt/factory-sandbox/toolchain")).toBe(false);
    expect(isRunnerInternalPath("/home/runner-other/x")).toBe(false);

    expect(isMountPath(RUSTUP_HOME)).toBe(true);
    expect(isMountPath(`${CARGO_HOME}/`)).toBe(true);
    expect(isMountPath(CARGO_REGISTRY)).toBe(true);
    expect(isMountPath(`${CARGO_TARGET_DIR}/debug`)).toBe(true);
    expect(isMountPath("/opt/factory-sandbox")).toBe(false);
    expect(isMountPath("/opt/factory-sandbox/cargo-other")).toBe(false);
    expect(isMountPath("/home/runner/work")).toBe(false);

    expect(isCachePath(CARGO_REGISTRY)).toBe(true);
    expect(isCachePath(`${CARGO_REGISTRY}/`)).toBe(true);
    expect(isCachePath(CARGO_TARGET_DIR)).toBe(true);
    expect(isCachePath(`${CARGO_TARGET_DIR}/debug`)).toBe(false);
    expect(isCachePath(CARGO_HOME)).toBe(false);
    expect(isCachePath(`${RUNNER_WORK}/target`)).toBe(false);
  });
});
