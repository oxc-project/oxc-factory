import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import {
  CARGO_HOME,
  CARGO_REGISTRY,
  CARGO_TARGET_DIR,
  RELAY_ACTION_PATH,
  RUNNER_HOME,
  RUSTUP_HOME,
  SANDBOX_BRANCH,
  SANDBOX_ENVIRONMENT,
  SANDBOX_WORKFLOW_PATH,
} from "./template.ts";
import {
  checkSandboxEnvironment,
  checkSandboxProtection,
  checkSandboxWorkflow,
  githubReads,
  lintSandboxWorkflow,
  sandboxRefusalReason,
  type BranchRule,
  type BypassActor,
  type ClassicProtection,
  type DeploymentBranchPolicy,
  type Environment,
  type RulesetSummary,
  type SandboxRefusal,
  type Tag,
  type WorkflowReads,
} from "./workflow-check.ts";

const REF = { owner: "oxc-project", repo: "oxc-factory" };
const HEAD = "a".repeat(40);
const DEFAULT_HEAD = "b".repeat(40);
const CACHE_SHA = "c".repeat(40);
const RELAY_SHA = "d".repeat(40);
const RELAY_ACTION = `${REF.owner}/${REF.repo}/${RELAY_ACTION_PATH}`;

/** A workflow that passes every rule: the template the prepare step and the lint agree on. */
const WORKFLOW = `name: factory sandbox
on:
  workflow_dispatch:
permissions:
  id-token: write
env:
  RUSTUP_HOME: ${RUSTUP_HOME}
  CARGO_HOME: ${CARGO_HOME}
  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}
jobs:
  sandbox:
    runs-on: ubuntu-24.04
    environment: ${SANDBOX_ENVIRONMENT}
    steps:
      - uses: actions/cache/restore@${CACHE_SHA}
        with:
          path: |
            ${CARGO_REGISTRY}
            ${CARGO_TARGET_DIR}
          key: factory-sandbox
      - uses: actions/cache/save@${CACHE_SHA}
        with:
          path: |
            ${CARGO_REGISTRY}
            ${CARGO_TARGET_DIR}
          key: factory-sandbox
      - uses: ${RELAY_ACTION}@${RELAY_SHA}
`;

/** An action.yml with no post: and no nested uses:, as every allowlisted action must have. */
const CLEAN_ACTION_YML = `name: clean
runs:
  using: composite
  steps:
    - run: echo clean
`;

const DEFAULT_RULES: readonly BranchRule[] = [
  { type: "update" },
  { type: "deletion" },
  { type: "non_fast_forward" },
];
const DEFAULT_RULESETS: readonly RulesetSummary[] = [
  { id: 42, target: "branch", enforcement: "active" },
];
const DEFAULT_ENVIRONMENT: Environment = {
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};
const DEFAULT_POLICIES: readonly DeploymentBranchPolicy[] = [
  { name: SANDBOX_BRANCH, type: "branch" },
];
const DEFAULT_TAGS: readonly Tag[] = [{ name: "sandbox-relay-v1", commit: { sha: RELAY_SHA } }];

/** What a test answers for each read: everything defaults to a workflow that passes. */
interface Answers {
  branchHead?: string;
  defaultHead?: string;
  branchText?: string | null;
  defaultText?: string | null;
  /** An action's `action.yml` by `owner/repo/path`: null for one GitHub cannot read. */
  actionYml?: Record<string, string | null>;
  tags?: readonly Tag[];
  rules?: readonly BranchRule[];
  rulesets?: readonly RulesetSummary[];
  /** The bypass list every ruleset read returns: `"absent"` for the field GitHub hides. */
  bypass?: readonly BypassActor[] | "absent";
  protection?: ClassicProtection | null;
  environment?: Environment | null;
  policies?: readonly DeploymentBranchPolicy[];
}

/** A `WorkflowReads` that answers `answers`, and records every read in the order it is asked. */
function fake(answers: Answers = {}) {
  const asked: string[] = [];
  const branchHead = answers.branchHead ?? HEAD;
  const defaultHead = answers.defaultHead ?? DEFAULT_HEAD;
  const branchText = answers.branchText === undefined ? WORKFLOW : answers.branchText;
  const defaultText = answers.defaultText === undefined ? WORKFLOW : answers.defaultText;

  const reads: WorkflowReads = {
    defaultBranchHead: async (ref) => {
      asked.push(`default head ${ref.owner}/${ref.repo}`);
      return { defaultBranch: "main", commit: defaultHead };
    },
    branchHead: async (ref, branch) => {
      asked.push(`head ${ref.owner}/${ref.repo} ${branch}`);
      return branchHead;
    },
    fileAt: async (ref, path, sha) => {
      asked.push(`file ${ref.owner}/${ref.repo}/${path}@${sha}`);
      if (path === SANDBOX_WORKFLOW_PATH) {
        if (ref.owner !== REF.owner || ref.repo !== REF.repo) return null;
        if (sha === branchHead) return branchText;
        if (sha === defaultHead) return defaultText;
        return null;
      }
      const found = answers.actionYml?.[`${ref.owner}/${ref.repo}/${path}`];
      return found === undefined ? CLEAN_ACTION_YML : found;
    },
    branchRules: async (ref, branch) => {
      asked.push(`rules ${ref.owner}/${ref.repo} ${branch}`);
      return answers.rules ?? DEFAULT_RULES;
    },
    rulesets: async (ref) => {
      asked.push(`rulesets ${ref.owner}/${ref.repo}`);
      return answers.rulesets ?? DEFAULT_RULESETS;
    },
    ruleset: async (ref, id) => {
      asked.push(`ruleset ${ref.owner}/${ref.repo} ${id}`);
      if (answers.bypass === undefined || answers.bypass === "absent") return {};
      return { bypass_actors: answers.bypass };
    },
    branchProtection: async (ref, branch) => {
      asked.push(`protection ${ref.owner}/${ref.repo} ${branch}`);
      return answers.protection ?? null;
    },
    environment: async (ref, name) => {
      asked.push(`environment ${ref.owner}/${ref.repo} ${name}`);
      return answers.environment === undefined ? DEFAULT_ENVIRONMENT : answers.environment;
    },
    branchPolicies: async (ref, name) => {
      asked.push(`policies ${ref.owner}/${ref.repo} ${name}`);
      return answers.policies ?? DEFAULT_POLICIES;
    },
    tags: async (ref) => {
      asked.push(`tags ${ref.owner}/${ref.repo}`);
      return answers.tags ?? DEFAULT_TAGS;
    },
  };
  return { reads, asked };
}

/** `text` with its first `from` replaced by `to`, refusing when the test's template changed. */
function edit(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the test's workflow does not hold "${from}"`);
  return text.replace(from, to);
}

/** Why the lint refuses `text`, or null when it accepts it. */
async function refusalOf(text: string, answers: Answers = {}): Promise<SandboxRefusal | null> {
  return await lintSandboxWorkflow(fake(answers).reads, REF, text);
}

describe("the sandbox workflow check", () => {
  it("passes on the template, and returns the branch head SHA", async () => {
    const found = fake();
    expect(await checkSandboxWorkflow(found.reads, REF)).toEqual({ ok: true, head: HEAD });
    expect(found.asked).toContain(`rules ${REF.owner}/${REF.repo} ${SANDBOX_BRANCH}`);
    expect(found.asked).toContain(`environment ${REF.owner}/${REF.repo} ${SANDBOX_ENVIRONMENT}`);
  });

  it("resolves both head SHAs first, then reads each copy at its own SHA", async () => {
    const found = fake();
    await checkSandboxWorkflow(found.reads, REF);
    expect(found.asked.slice(0, 4)).toEqual([
      `head ${REF.owner}/${REF.repo} ${SANDBOX_BRANCH}`,
      `default head ${REF.owner}/${REF.repo}`,
      `file ${REF.owner}/${REF.repo}/${SANDBOX_WORKFLOW_PATH}@${HEAD}`,
      `file ${REF.owner}/${REF.repo}/${SANDBOX_WORKFLOW_PATH}@${DEFAULT_HEAD}`,
    ]);
  });

  it("never reads the workflow by branch name", async () => {
    const found = fake();
    await checkSandboxWorkflow(found.reads, REF);
    const reads = found.asked.filter((one) => one.includes(SANDBOX_WORKFLOW_PATH));
    expect(reads).toHaveLength(2);
    expect(reads.some((one) => one.endsWith(`@${SANDBOX_BRANCH}`))).toBe(false);
  });

  it("refuses a branch copy that differs from the default branch's", async () => {
    const found = fake({
      defaultText: edit(WORKFLOW, "runs-on: ubuntu-24.04", "runs-on: ubuntu-22.04"),
    });
    expect(await checkSandboxWorkflow(found.reads, REF)).toEqual({
      ok: false,
      refusal: "differs",
      reason: sandboxRefusalReason("differs"),
    });
  });

  it("refuses a copy missing at either head", async () => {
    expect((await checkSandboxWorkflow(fake({ branchText: null }).reads, REF)).ok).toBe(false);
    expect(await checkSandboxWorkflow(fake({ branchText: null }).reads, REF)).toMatchObject({
      refusal: "missing",
    });
    expect(await checkSandboxWorkflow(fake({ defaultText: null }).reads, REF)).toMatchObject({
      refusal: "missing",
    });
  });

  it("refuses a weak environment, and gives each refusal its fixed reason", async () => {
    const found = fake({
      environment: {
        deployment_branch_policy: { protected_branches: true, custom_branch_policies: true },
      },
    });
    expect(await checkSandboxWorkflow(found.reads, REF)).toEqual({
      ok: false,
      refusal: "environment-protected",
      reason: sandboxRefusalReason("environment-protected"),
    });
  });
});

describe("the sandbox workflow lint", () => {
  it("accepts the template", async () => {
    expect(await refusalOf(WORKFLOW)).toBeNull();
  });

  it("refuses a workflow that is not a YAML mapping", async () => {
    expect(await refusalOf("on: [unterminated")).toBe("parse");
    expect(await refusalOf("- a\n- b\n")).toBe("parse");
  });

  it("refuses an action off the allowlist", async () => {
    const text = edit(
      WORKFLOW,
      `actions/cache/restore@${CACHE_SHA}`,
      `actions/checkout@${CACHE_SHA}`,
    );
    expect(await refusalOf(text)).toBe("action-allowed");
  });

  it("refuses a tag pin, and any pin that is not a full commit SHA", async () => {
    expect(
      await refusalOf(
        edit(WORKFLOW, `actions/cache/restore@${CACHE_SHA}`, "actions/cache/restore@v4"),
      ),
    ).toBe("action-pin");
    expect(await refusalOf(edit(WORKFLOW, `@${CACHE_SHA}`, `@${CACHE_SHA.slice(0, 39)}`))).toBe(
      "action-pin",
    );
  });

  it("refuses a relay pin no relay tag points at", async () => {
    expect(await refusalOf(edit(WORKFLOW, `@${RELAY_SHA}`, `@${"e".repeat(40)}`))).toBe(
      "relay-pin",
    );
    // A tag that points elsewhere, or a tag outside the pattern, does not pin the relay.
    expect(
      await refusalOf(WORKFLOW, {
        tags: [{ name: "sandbox-relay-v1", commit: { sha: "e".repeat(40) } }],
      }),
    ).toBe("relay-pin");
    expect(await refusalOf(WORKFLOW, { tags: [{ name: "v1", commit: { sha: RELAY_SHA } }] })).toBe(
      "relay-pin",
    );
    expect(await refusalOf(WORKFLOW, { tags: [] })).toBe("relay-pin");
  });

  it("refuses the relay in a fork, and a relay that is not this repository's", async () => {
    const fork = edit(WORKFLOW, RELAY_ACTION, `someone/oxc-factory/${RELAY_ACTION_PATH}`);
    expect(await refusalOf(fork)).toBe("relay-fork");
  });

  it("refuses a runs-on label off the allowlist", async () => {
    expect(await refusalOf(edit(WORKFLOW, "runs-on: ubuntu-24.04", "runs-on: ubuntu-latest"))).toBe(
      "runs-on",
    );
    expect(await refusalOf(edit(WORKFLOW, "runs-on: ubuntu-24.04", "runs-on: self-hosted"))).toBe(
      "runs-on",
    );
  });

  it("refuses an action whose action.yml at the pinned SHA declares a post: or post-if:", async () => {
    expect(
      await refusalOf(WORKFLOW, {
        actionYml: {
          "actions/cache/restore/action.yml": `${CLEAN_ACTION_YML}post: cleanup\n`,
        },
      }),
    ).toBe("action-post");
    expect(
      await refusalOf(WORKFLOW, {
        actionYml: {
          "actions/cache/restore/action.yml": `${CLEAN_ACTION_YML}post-if: success()\n`,
        },
      }),
    ).toBe("action-post");
    expect(
      await refusalOf(WORKFLOW, {
        actionYml: {
          [`${RELAY_ACTION}/action.yml`]: `${CLEAN_ACTION_YML}post: cleanup\n`,
        },
      }),
    ).toBe("action-post");
  });

  it("refuses an action whose action.yml declares a nested uses:", async () => {
    expect(
      await refusalOf(WORKFLOW, {
        actionYml: {
          "actions/cache/save/action.yml": `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${CACHE_SHA}\n`,
        },
      }),
    ).toBe("action-uses");
  });

  it("refuses an action whose action.yml it cannot read", async () => {
    expect(
      await refusalOf(WORKFLOW, { actionYml: { "actions/cache/save/action.yml": null } }),
    ).toBe("action-yml");
  });

  it("refuses a step after the relay, and a workflow with no relay", async () => {
    const relayStep = `      - uses: ${RELAY_ACTION}@${RELAY_SHA}\n`;
    expect(
      await refusalOf(edit(WORKFLOW, relayStep, `${relayStep}      - run: echo after\n`)),
    ).toBe("relay-last");
    expect(await refusalOf(edit(WORKFLOW, relayStep, ""))).toBe("relay-missing");
  });

  it("refuses a second job", async () => {
    const text = `${WORKFLOW}  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo\n`;
    expect(await refusalOf(text)).toBe("jobs");
  });

  it("refuses container:, services:, a job-level permissions or a job-level uses:", async () => {
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "    environment: factory-sandbox",
          "    environment: factory-sandbox\n    container: ubuntu:24.04",
        ),
      ),
    ).toBe("container");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "    environment: factory-sandbox",
          "    environment: factory-sandbox\n    services:\n      db:\n        image: postgres",
        ),
      ),
    ).toBe("container");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "    environment: factory-sandbox",
          "    environment: factory-sandbox\n    permissions:\n      id-token: write",
        ),
      ),
    ).toBe("job-permissions");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "    environment: factory-sandbox",
          `    environment: factory-sandbox\n    uses: ${REF.owner}/${REF.repo}/.github/workflows/factory-sandbox.yml@main`,
        ),
      ),
    ).toBe("job-uses");
  });

  it("refuses another trigger, and an input on the one it has", async () => {
    expect(await refusalOf(edit(WORKFLOW, "on:\n  workflow_dispatch:", "on:\n  push:"))).toBe(
      "trigger",
    );
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "on:\n  workflow_dispatch:",
          "on:\n  workflow_dispatch:\n    inputs:\n      target:\n        description: x",
        ),
      ),
    ).toBe("inputs");
  });

  it("refuses ${{ github.event }} in a run: or an env:", async () => {
    const relayStep = `      - uses: ${RELAY_ACTION}@${RELAY_SHA}\n`;
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          relayStep,
          `      - run: echo "\${{ github.event.issue.title }}"\n${relayStep}`,
        ),
      ),
    ).toBe("github-event");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}`,
          `  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}\n  TITLE: \${{ github.event.issue.title }}`,
        ),
      ),
    ).toBe("github-event");
  });

  it("refuses always(), continue-on-error, secrets., github.token, strategy and matrix", async () => {
    const saveStep = `      - uses: actions/cache/save@${CACHE_SHA}`;
    expect(await refusalOf(edit(WORKFLOW, saveStep, `      - if: always()\n${saveStep}`))).toBe(
      "always",
    );
    expect(
      await refusalOf(edit(WORKFLOW, saveStep, `      - continue-on-error: true\n${saveStep}`)),
    ).toBe("continue-on-error");
    const relayStep = `      - uses: ${RELAY_ACTION}@${RELAY_SHA}\n`;
    expect(
      await refusalOf(
        edit(WORKFLOW, relayStep, `      - run: echo "\${{ secrets.TOKEN }}"\n${relayStep}`),
      ),
    ).toBe("secrets");
    expect(
      await refusalOf(
        edit(WORKFLOW, relayStep, `      - run: echo "\${{ github.token }}"\n${relayStep}`),
      ),
    ).toBe("github-token");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "    environment: factory-sandbox",
          "    environment: factory-sandbox\n    strategy:\n      matrix:\n        os: [ubuntu-24.04]",
        ),
      ),
    ).toBe("strategy");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}`,
          `  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}\n  OS: \${{ matrix.os }}`,
        ),
      ),
    ).toBe("strategy");
  });

  it("refuses permissions that are not exactly { id-token: write }", async () => {
    expect(
      await refusalOf(
        edit(WORKFLOW, "permissions:\n  id-token: write", "permissions:\n  contents: read"),
      ),
    ).toBe("permissions");
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          "permissions:\n  id-token: write",
          "permissions:\n  id-token: write\n  contents: read",
        ),
      ),
    ).toBe("permissions");
    expect(await refusalOf(edit(WORKFLOW, "permissions:\n  id-token: write", ""))).toBe(
      "permissions",
    );
  });

  it("refuses a job that does not name the factory-sandbox environment", async () => {
    expect(
      await refusalOf(edit(WORKFLOW, `environment: ${SANDBOX_ENVIRONMENT}`, "environment: prod")),
    ).toBe("environment");
    expect(await refusalOf(edit(WORKFLOW, `    environment: ${SANDBOX_ENVIRONMENT}\n`, ""))).toBe(
      "environment",
    );
  });

  it("refuses a cache path outside the fixed set", async () => {
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `            ${CARGO_TARGET_DIR}\n`,
          "            /opt/factory-sandbox/build\n",
        ),
      ),
    ).toBe("cache-path");
    expect(
      await refusalOf(
        edit(WORKFLOW, `            ${CARGO_REGISTRY}\n`, `            ${CARGO_REGISTRY}/cache\n`),
      ),
    ).toBe("cache-path");
  });

  it("refuses a mount of a runner-internal path, or of a directory that is not fixed", async () => {
    expect(
      await refusalOf(
        edit(WORKFLOW, `  CARGO_HOME: ${CARGO_HOME}`, `  CARGO_HOME: ${RUNNER_HOME}/cargo`),
      ),
    ).toBe("runner-path");
    expect(
      await refusalOf(
        edit(WORKFLOW, `  RUSTUP_HOME: ${RUSTUP_HOME}`, "  RUSTUP_HOME: /opt/rustup"),
      ),
    ).toBe("mount");
    expect(
      await refusalOf(
        edit(WORKFLOW, `  CARGO_HOME: ${CARGO_HOME}`, `  CARGO_HOME: ${CARGO_TARGET_DIR}`),
      ),
    ).toBe("mount");
  });

  it("refuses an input it does not take, wherever it is passed", async () => {
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `  CARGO_TARGET_DIR: ${CARGO_TARGET_DIR}`,
          "  CARGO_TARGET_DIR: ${{ inputs.target }}",
        ),
      ),
    ).toBe("inputs");
  });
  it("accepts a fixed directory prepended to another value, as PATH does", async () => {
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `  CARGO_HOME: ${CARGO_HOME}`,
          `  CARGO_HOME: ${CARGO_HOME}\n  PATH: ${CARGO_HOME}/bin:$PATH`,
        ),
      ),
    ).toBeNull();
    // Each absolute path in such a value must still be fixed.
    expect(
      await refusalOf(
        edit(
          WORKFLOW,
          `  CARGO_HOME: ${CARGO_HOME}`,
          `  CARGO_HOME: ${CARGO_HOME}\n  PATH: /usr/bin:$PATH`,
        ),
      ),
    ).toBe("mount");
  });
});

describe("the branch protection check", () => {
  it("passes when the branch blocks updates, deletions and force pushes", async () => {
    expect(await checkSandboxProtection(fake().reads, REF)).toBeNull();
  });

  it("refuses each missing rule, one reason each", async () => {
    expect(
      await checkSandboxProtection(
        fake({ rules: [{ type: "deletion" }, { type: "non_fast_forward" }] }).reads,
        REF,
      ),
    ).toBe("updates");
    expect(
      await checkSandboxProtection(
        fake({ rules: [{ type: "update" }, { type: "non_fast_forward" }] }).reads,
        REF,
      ),
    ).toBe("deletions");
    expect(
      await checkSandboxProtection(
        fake({ rules: [{ type: "update" }, { type: "deletion" }] }).reads,
        REF,
      ),
    ).toBe("force-pushes");
    expect(await checkSandboxProtection(fake({ rules: [] }).reads, REF)).toBe("updates");
  });

  it("accepts classic branch protection that blocks the same three", async () => {
    expect(
      await checkSandboxProtection(
        fake({
          rules: [],
          protection: {
            restrictions: {},
            allow_deletions: { enabled: false },
            allow_force_pushes: { enabled: false },
          },
        }).reads,
        REF,
      ),
    ).toBeNull();
  });

  it("refuses classic protection that still allows force pushes", async () => {
    expect(
      await checkSandboxProtection(
        fake({
          rules: [{ type: "update" }, { type: "deletion" }],
          protection: { allow_force_pushes: { enabled: true } },
        }).reads,
        REF,
      ),
    ).toBe("force-pushes");
  });

  it("reads each active branch ruleset by id for its bypass list", async () => {
    const found = fake({
      rulesets: [
        { id: 42, target: "branch", enforcement: "active" },
        { id: 43, target: "branch", enforcement: "disabled" },
        { id: 44, target: "tag", enforcement: "active" },
      ],
    });
    expect(await checkSandboxProtection(found.reads, REF)).toBeNull();
    expect(found.asked).toContain(`ruleset ${REF.owner}/${REF.repo} 42`);
    expect(found.asked).not.toContain(`ruleset ${REF.owner}/${REF.repo} 43`);
    expect(found.asked).not.toContain(`ruleset ${REF.owner}/${REF.repo} 44`);
  });

  it("accepts an absent bypass list, which the App's administration read cannot see", async () => {
    expect(await checkSandboxProtection(fake({ bypass: "absent" }).reads, REF)).toBeNull();
    expect(await checkSandboxProtection(fake({ bypass: [] }).reads, REF)).toBeNull();
  });

  it("accepts a bypass list that names only admins", async () => {
    expect(
      await checkSandboxProtection(
        fake({ bypass: [{ actor_id: 1, actor_type: "OrganizationAdmin" }] }).reads,
        REF,
      ),
    ).toBeNull();
    expect(
      await checkSandboxProtection(
        fake({ bypass: [{ actor_id: 5, actor_type: "RepositoryRole" }] }).reads,
        REF,
      ),
    ).toBeNull();
  });

  it("refuses a bypass list that names anyone but admins", async () => {
    expect(
      await checkSandboxProtection(
        fake({ bypass: [{ actor_id: 7, actor_type: "Team" }] }).reads,
        REF,
      ),
    ).toBe("bypass");
    expect(
      await checkSandboxProtection(
        fake({ bypass: [{ actor_id: 4, actor_type: "RepositoryRole" }] }).reads,
        REF,
      ),
    ).toBe("bypass");
    expect(
      await checkSandboxProtection(
        fake({ bypass: [{ actor_id: null, actor_type: "DeployKey" }] }).reads,
        REF,
      ),
    ).toBe("bypass");
    expect(
      await checkSandboxProtection(
        fake({
          bypass: [
            { actor_id: 1, actor_type: "OrganizationAdmin" },
            { actor_id: 9, actor_type: "Integration" },
          ],
        }).reads,
        REF,
      ),
    ).toBe("bypass");
  });
});

describe("the environment check", () => {
  it("passes when its one policy names exactly factory/sandbox, with no wildcard", async () => {
    expect(await checkSandboxEnvironment(fake().reads, REF)).toBeNull();
  });

  it("refuses a missing environment", async () => {
    expect(await checkSandboxEnvironment(fake({ environment: null }).reads, REF)).toBe(
      "environment-missing",
    );
  });

  it("refuses protected branches, no custom policies, or no policy at all", async () => {
    expect(
      await checkSandboxEnvironment(
        fake({
          environment: {
            deployment_branch_policy: { protected_branches: true, custom_branch_policies: true },
          },
        }).reads,
        REF,
      ),
    ).toBe("environment-protected");
    expect(
      await checkSandboxEnvironment(
        fake({
          environment: {
            deployment_branch_policy: { protected_branches: false, custom_branch_policies: false },
          },
        }).reads,
        REF,
      ),
    ).toBe("environment-custom");
    expect(
      await checkSandboxEnvironment(
        fake({ environment: { deployment_branch_policy: null } }).reads,
        REF,
      ),
    ).toBe("environment-policy");
    expect(await checkSandboxEnvironment(fake({ environment: {} }).reads, REF)).toBe(
      "environment-policy",
    );
  });

  it("refuses any policy but exactly one", async () => {
    expect(await checkSandboxEnvironment(fake({ policies: [] }).reads, REF)).toBe(
      "environment-policy",
    );
    expect(
      await checkSandboxEnvironment(
        fake({
          policies: [
            { name: SANDBOX_BRANCH, type: "branch" },
            { name: "main", type: "branch" },
          ],
        }).reads,
        REF,
      ),
    ).toBe("environment-policy");
  });

  it("refuses a wildcard, another name, or a tag policy", async () => {
    expect(
      await checkSandboxEnvironment(
        fake({ policies: [{ name: "factory/*", type: "branch" }] }).reads,
        REF,
      ),
    ).toBe("environment-wildcard");
    expect(
      await checkSandboxEnvironment(
        fake({ policies: [{ name: "main", type: "branch" }] }).reads,
        REF,
      ),
    ).toBe("environment-policy-name");
    expect(
      await checkSandboxEnvironment(
        fake({ policies: [{ name: SANDBOX_BRANCH, type: "tag" }] }).reads,
        REF,
      ),
    ).toBe("environment-policy-type");
    expect(
      await checkSandboxEnvironment(fake({ policies: [{ name: SANDBOX_BRANCH }] }).reads, REF),
    ).toBe("environment-policy-type");
  });
});

describe("githubReads", () => {
  /** An Octokit that answers each endpoint, and records the calls the binding makes. */
  function octokit() {
    const asked: string[] = [];
    const fake = {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: "main" } }),
          getBranch: async ({ branch }: { branch: string }) => {
            asked.push(`getBranch ${branch}`);
            return { data: { commit: { sha: DEFAULT_HEAD } } };
          },
          getCommit: async ({ ref }: { ref: string }) => {
            asked.push(`getCommit ${ref}`);
            return { data: { sha: HEAD } };
          },
          getContent: async ({ path, ref }: { path: string; ref: string }) => {
            asked.push(`getContent ${path}@${ref}`);
            return { data: { type: "file", encoding: "base64", content: btoa(WORKFLOW) } };
          },
          getBranchRules: async ({ branch }: { branch: string }) => {
            asked.push(`getBranchRules ${branch}`);
            return { data: DEFAULT_RULES };
          },
          getRepoRulesets: async () => {
            asked.push("getRepoRulesets");
            return { data: DEFAULT_RULESETS };
          },
          getRepoRuleset: async ({ ruleset_id }: { ruleset_id: number }) => {
            asked.push(`getRepoRuleset ${ruleset_id}`);
            return { data: { id: ruleset_id } };
          },
          getBranchProtection: async () => {
            asked.push("getBranchProtection");
            throw Object.assign(new Error("Forbidden"), { status: 403 });
          },
          getEnvironment: async ({ environment_name }: { environment_name: string }) => {
            asked.push(`getEnvironment ${environment_name}`);
            return { data: DEFAULT_ENVIRONMENT };
          },
          listDeploymentBranchPolicies: async ({
            environment_name,
          }: {
            environment_name: string;
          }) => {
            asked.push(`listDeploymentBranchPolicies ${environment_name}`);
            return {
              data: { total_count: DEFAULT_POLICIES.length, branch_policies: DEFAULT_POLICIES },
            };
          },
          listTags: async () => {
            asked.push("listTags");
            return { data: DEFAULT_TAGS };
          },
        },
      },
      paginate: async (
        method: (params: Record<string, unknown>) => Promise<{ data: unknown }>,
        params: Record<string, unknown>,
      ) => {
        const { data } = await method(params);
        if (Array.isArray(data)) return data;
        const found = Object.values(data as Record<string, unknown>).find((value) =>
          Array.isArray(value),
        );
        return found ?? [];
      },
    };
    return { github: fake as unknown as Octokit, asked };
  }

  it("binds each read to its endpoint, and reads a ruleset by id", async () => {
    const found = octokit();
    const reads = githubReads(found.github);
    expect(await reads.branchHead(REF, SANDBOX_BRANCH)).toBe(HEAD);
    expect(await reads.defaultBranchHead(REF)).toEqual({
      defaultBranch: "main",
      commit: DEFAULT_HEAD,
    });
    expect(await reads.fileAt(REF, SANDBOX_WORKFLOW_PATH, HEAD)).toBe(WORKFLOW);
    expect(await reads.branchRules(REF, SANDBOX_BRANCH)).toEqual(DEFAULT_RULES);
    expect(await reads.rulesets(REF)).toEqual(DEFAULT_RULESETS);
    expect(await reads.ruleset(REF, 42)).toEqual({ id: 42 });
    // The App holds administration read but not write, so classic protection may answer 403.
    expect(await reads.branchProtection(REF, SANDBOX_BRANCH)).toBeNull();
    expect(await reads.environment(REF, SANDBOX_ENVIRONMENT)).toEqual(DEFAULT_ENVIRONMENT);
    expect(await reads.branchPolicies(REF, SANDBOX_ENVIRONMENT)).toEqual(DEFAULT_POLICIES);
    expect(await reads.tags(REF)).toEqual(DEFAULT_TAGS);
    expect(found.asked).toEqual([
      `getCommit ${SANDBOX_BRANCH}`,
      "getBranch main",
      `getContent ${SANDBOX_WORKFLOW_PATH}@${HEAD}`,
      `getBranchRules ${SANDBOX_BRANCH}`,
      "getRepoRulesets",
      "getRepoRuleset 42",
      "getBranchProtection",
      `getEnvironment ${SANDBOX_ENVIRONMENT}`,
      `listDeploymentBranchPolicies ${SANDBOX_ENVIRONMENT}`,
      "listTags",
    ]);
  });
});
