/// <reference types="vite/client" />
import { describe, expect, it } from "vite-plus/test";
import { parse as parseYaml } from "yaml";
import relayTestText from "../../../../.github/workflows/sandbox-relay-test.yml?raw";
import actionText from "../../../../.github/actions/sandbox-relay/action.yml?raw";
import controlsText from "../../../../.github/actions/sandbox-relay/controls/action.yml?raw";
import templateText from "../../../../.github/actions/sandbox-relay/factory-sandbox.yml?raw";
import probeText from "../../../../.github/actions/sandbox-relay/probe.js?raw";
import relayText from "../../../../.github/actions/sandbox-relay/relay.js?raw";
import FIXTURE_TEXT from "./protocol.fixture.json?raw";
import { MAX_FRAME_CHARS, MAX_OUTPUT_CHARS, RELAY_TOKEN_HEADER } from "./sandbox.ts";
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
  SANDBOX_TEMPLATE_PATH,
  SANDBOX_WORKFLOW_PATH,
  isCachePath,
  isMountPath,
  isRelayTag,
  isRunnerInternalPath,
  isRunnerLabel,
  isSandboxAction,
} from "./template.ts";
import { lintSandboxWorkflow, type Tag, type WorkflowReads } from "./workflow-check.ts";

describe("the sandbox workflow's fixed facts", () => {
  it("pins the file, the branch and the environment", () => {
    expect(SANDBOX_WORKFLOW_PATH).toBe(".github/workflows/factory-sandbox.yml");
    expect(SANDBOX_BRANCH).toBe("factory/sandbox");
    expect(SANDBOX_ENVIRONMENT).toBe("factory-sandbox");
    expect(RELAY_ACTION_PATH).toBe(".github/actions/sandbox-relay");
    expect(SANDBOX_TEMPLATE_PATH).toBe(".github/actions/sandbox-relay/factory-sandbox.yml");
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

/** This repository, which the template's relay step names. */
const REF = { owner: "oxc-project", repo: "oxc-factory" };

/** The relay step's `uses:` in the template: the action and its pinned SHA. */
function templateRelayPin(): { action: string; sha: string; comment: string } {
  const line = /^\s*uses: (\S+\/\.github\/actions\/sandbox-relay)@([0-9a-f]{40}) # (\S+)$/m.exec(
    templateText,
  );
  if (line === null) throw new Error("the template has no pinned relay step");
  return { action: line[1]!, sha: line[2]!, comment: line[3]! };
}

/**
 * Reads that answer the lint as GitHub would for the template: the cache action's `action.yml`
 * (no `post:`, no nested `uses:`, as `actions/cache/restore` has), this repository's relay
 * `action.yml` as committed, and `tags`.
 */
function templateReads(tags: readonly Tag[]): WorkflowReads {
  const unused = async (): Promise<never> => {
    throw new Error("the lint reads only files and tags");
  };
  return {
    defaultBranchHead: unused,
    branchHead: unused,
    branchRules: unused,
    rulesets: unused,
    ruleset: unused,
    branchProtection: unused,
    environment: unused,
    branchPolicies: unused,
    fileAt: async (ref, path) => {
      if (ref.owner === "actions" && ref.repo === "cache" && path === "restore/action.yml") {
        return "name: Restore Cache\nruns:\n  using: node24\n  main: ../dist/restore-only/index.js\n";
      }
      if (
        ref.owner === REF.owner &&
        ref.repo === REF.repo &&
        path === `${RELAY_ACTION_PATH}/action.yml`
      ) {
        return actionText;
      }
      return null;
    },
    tags: async () => tags,
  };
}

describe("the sandbox workflow template", () => {
  it("passes the lint but for the relay's pin, which waits for the first relay tag", async () => {
    const pin = templateRelayPin();
    expect(pin.action).toBe(`${REF.owner}/${REF.repo}/${RELAY_ACTION_PATH}`);
    expect(pin.comment.startsWith(RELAY_TAG_PREFIX)).toBe(true);
    // No relay tag yet: the pin is the one refusal.
    expect(await lintSandboxWorkflow(templateReads([]), REF, templateText)).toBe("relay-pin");
    expect(
      await lintSandboxWorkflow(
        templateReads([{ name: "v1", commit: { sha: pin.sha } }]),
        REF,
        templateText,
      ),
    ).toBe("relay-pin");
    // Once a person cuts the tag and pins it, the template passes as it stands.
    expect(
      await lintSandboxWorkflow(
        templateReads([{ name: `${RELAY_TAG_PREFIX}1`, commit: { sha: pin.sha } }]),
        REF,
        templateText,
      ),
    ).toBeNull();
  });

  it("checks out and installs Node.js with run steps, and sets the fixed paths", () => {
    const workflow = parseYaml(templateText) as {
      jobs: Record<string, { "runs-on": string; env: Record<string, string>; steps: unknown[] }>;
    };
    const [job] = Object.values(workflow.jobs);
    expect(job?.env).toEqual(MOUNT_ENV);
    expect(RUNNER_LABELS).toContain(job?.["runs-on"]);
    const uses = (job?.steps ?? []).flatMap((step) =>
      typeof step === "object" && step !== null && "uses" in step ? [String(step.uses)] : [],
    );
    expect(uses.map((one) => one.slice(0, one.indexOf("@")))).toEqual([
      "actions/cache/restore",
      `${REF.owner}/${REF.repo}/${RELAY_ACTION_PATH}`,
    ]);
    expect(templateText).not.toMatch(/uses:\s*actions\/(?:checkout|setup-node)/);
    const cache = (job?.steps ?? []).find(
      (step) => typeof step === "object" && step !== null && "with" in step,
    ) as { with: { path: string } } | undefined;
    expect(cache?.with.path.trim().split("\n")).toEqual([...CACHE_PATHS]);
    for (const path of [...MOUNT_PATHS, ...CACHE_PATHS])
      expect(path.startsWith(RUNNER_HOME)).toBe(false);
    // The relay's Node.js comes from a pinned tarball, checked against its SHA-256.
    expect(templateText).toMatch(/version=v\d+\.\d+\.\d+\n/);
    expect(templateText).toMatch(/sha256=[0-9a-f]{64}\n/);
    expect(templateText).toContain("sha256sum --check --strict");
  });

  it("gives the relay action and its helper no post: step, and the relay no uses:", () => {
    const action = parseYaml(actionText) as Record<string, unknown>;
    expect(action).not.toHaveProperty("post");
    expect(actionText).not.toMatch(/^\s*(?:-\s+)?uses:/m);
    expect(action.runs).toMatchObject({ using: "composite" });
    const controls = parseYaml(controlsText) as { runs: Record<string, unknown> };
    expect(controls.runs).toEqual({ using: "node24", main: "../probe.js" });
    // The template never uses the helper: only the self-test workflow does.
    expect(templateText).not.toContain("controls");
  });
});

describe("the relay script", () => {
  const fixture = JSON.parse(FIXTURE_TEXT) as { connect: { path: string; header: string } };

  /** The value of `const <name> = <value>;` in the relay script. */
  function constant(name: string): string | undefined {
    return new RegExp(`^const ${name} =\\s*([^;]+);`, "m").exec(relayText)?.[1]?.trim();
  }

  it("speaks the protocol fixture's path, header and caps", () => {
    expect(constant("SANDBOX_PATH")).toBe(JSON.stringify(fixture.connect.path));
    expect(constant("TOKEN_HEADER")).toBe(JSON.stringify(fixture.connect.header));
    expect(constant("TOKEN_HEADER")).toBe(JSON.stringify(RELAY_TOKEN_HEADER));
    expect(constant("MAX_FRAME_CHARS")).toBe("512 * 1024");
    expect(512 * 1024).toBe(MAX_FRAME_CHARS);
    expect(constant("MAX_OUTPUT_CHARS")).toBe("128 * 1024");
    expect(128 * 1024).toBe(MAX_OUTPUT_CHARS);
  });

  it("mounts exactly the fixed paths, and pins the sandbox image by digest", () => {
    expect(constant("RUSTUP_HOME")).toBe(JSON.stringify(RUSTUP_HOME));
    expect(constant("CARGO_HOME")).toBe(JSON.stringify(CARGO_HOME));
    expect(constant("CARGO_TARGET_DIR")).toBe(JSON.stringify(CARGO_TARGET_DIR));
    expect(constant("IMAGE")).toMatch(/^"docker\.io\/library\/node@sha256:[0-9a-f]{64}"$/);
    expect(relayText).toContain("`node:24-trixie`");
  });

  it("is plain JavaScript with no import, and the self-test runs on every allowed label", () => {
    for (const text of [relayText, probeText]) {
      expect(text).not.toMatch(/^\s*import\s/m);
      expect(text).not.toMatch(/\brequire\(/);
    }
    const workflow = parseYaml(relayTestText) as {
      permissions: unknown;
      jobs: Record<string, { strategy: { matrix: { runner: string[] } } }>;
    };
    expect(workflow.permissions).toEqual({ "id-token": "write" });
    expect(relayTestText).not.toContain("secrets.");
    const [job] = Object.values(workflow.jobs);
    expect(job?.strategy.matrix.runner).toEqual([...RUNNER_LABELS]);
  });
});
