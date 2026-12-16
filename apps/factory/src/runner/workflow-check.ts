/**
 * The sandbox workflow check: what the factory reads, and what it refuses, before it dispatches
 * the workflow on `factory/sandbox` to run an agent's sandbox on the repository's own
 * GitHub-hosted runner.
 *
 * The workflow runs with the repository's Actions permissions and the repository's secrets, so
 * the check is the factory's floor for it. It reads the branch's head SHA, reads the workflow at
 * that SHA (never by branch name) and the default branch's copy at its own head, and refuses
 * unless the two are byte for byte the same. So the workflow that runs is the one a person
 * merged on the default branch, and a change to it reaches the branch only through that same
 * review. The lint then refuses anything the fixed facts (`runner/template.ts`) do not allow, and
 * the protection checks refuse a branch or environment anyone could push to, delete or deploy
 * from. On success it returns the branch head SHA, which the caller records and later checks
 * against the token's `workflow_sha` and `ref_protected` (a second check).
 *
 * The reads are injected (`WorkflowReads`), so the logic is unit-tested without GitHub and
 * `githubReads()` binds it to the App's Octokit. Each read's fine-grained permission, as GitHub's
 * REST docs list it:
 * - `contents` (read): the workflow file at a SHA (`GET /repos/{owner}/{repo}/contents/{path}`),
 *   the branch's head commit (`GET /repos/{owner}/{repo}/commits/{ref}`) and the tags
 *   (`GET /repos/{owner}/{repo}/tags`);
 * - `administration` (read): the rules that apply to the branch
 *   (`GET /repos/{owner}/{repo}/rules/branches/{branch}`), the rulesets
 *   (`GET /repos/{owner}/{repo}/rulesets`, `GET /repos/{owner}/{repo}/rulesets/{ruleset_id}`) and
 *   classic branch protection (`GET /repos/{owner}/{repo}/branches/{branch}/protection`);
 * - `environments` (read): the environment
 *   (`GET /repos/{owner}/{repo}/environments/{environment_name}`) and its deployment branch
 *   policies (`GET /repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies`).
 *
 * The bypass list is the one read the App often cannot see: GitHub returns `bypass_actors` only to
 * a caller with write access to the ruleset, and the App holds administration read. The list
 * endpoints return none at all. So the check reads each active ruleset by id, accepts one whose
 * `bypass_actors` is absent (the byte compare plus the token's `workflow_sha` and `ref_protected`
 * carry that check), and refuses only a returned list that names anyone but admins. The adopter
 * steps list the permissions above, and a person confirms the bypass lists the App cannot read.
 */
import { parse as parseYaml } from "yaml";
import { defaultBranchHead } from "../environment.ts";
import { fileAt, httpStatus, type Octokit, type RepoRef } from "../github.ts";
import {
  MOUNT_ENV,
  RELAY_ACTION_PATH,
  RELAY_TAG_PATTERN,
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

/**
 * Why the check refused to dispatch the sandbox workflow. Each is a fixed phrase
 * (`sandboxRefusalReason()`), so a refusal a run logs or posts never carries the workflow's text.
 */
export type SandboxRefusal =
  /** The workflow is missing at one of the two heads. */
  | "missing"
  /** The `factory/sandbox` copy differs from the default branch's at its head. */
  | "differs"
  /** The workflow is not a YAML mapping. */
  | "parse"
  /** It does not have exactly one job. */
  | "jobs"
  /** The top-level `permissions` are not exactly `{ id-token: write }`. */
  | "permissions"
  /** A job sets its own `permissions`. */
  | "job-permissions"
  /** A job calls another workflow with `uses:`. */
  | "job-uses"
  /** It names a `container:` or a `services:`. */
  | "container"
  /** A trigger other than `workflow_dispatch`. */
  | "trigger"
  /** It takes an input, or passes an input it does not take. */
  | "inputs"
  /** `runs-on` is not a plain string from the label allowlist. */
  | "runs-on"
  /** The job does not name the `factory-sandbox` environment. */
  | "environment"
  /** It uses a `strategy` or a `matrix`. */
  | "strategy"
  /** It runs a step with `always()`. */
  | "always"
  /** A step sets `continue-on-error`. */
  | "continue-on-error"
  /** It reads `github.token`. */
  | "github-token"
  /** It reads a secret. */
  | "secrets"
  /** A `run:` or `env:` value reads `github.event`. */
  | "github-event"
  /** It has no steps. */
  | "steps"
  /** A `uses:` is not pinned at a full commit SHA. */
  | "action-pin"
  /** An action is not on the allowlist. */
  | "action-allowed"
  /** An action's `action.yml` could not be read at its pinned SHA. */
  | "action-yml"
  /** An action declares a `post:` or `post-if:` step. */
  | "action-post"
  /** An action declares a nested `uses:`. */
  | "action-uses"
  /** No step uses the relay action. */
  | "relay-missing"
  /** A step follows the relay step. */
  | "relay-last"
  /** The relay step does not use this repository's relay action. */
  | "relay-fork"
  /** The relay step's SHA is not one a relay release tag points at. */
  | "relay-pin"
  /** A cache step's `path:` is outside the fixed cache paths. */
  | "cache-path"
  /** The workflow mounts, or points a variable at, a directory that is not fixed. */
  | "mount"
  /** The workflow mounts, or points a variable at, a runner-internal directory. */
  | "runner-path"
  /** The branch has no rule that blocks updates. */
  | "updates"
  /** The branch has no rule that blocks deletions. */
  | "deletions"
  /** The branch has no rule that blocks force pushes. */
  | "force-pushes"
  /** A ruleset's bypass list names someone other than admins. */
  | "bypass"
  /** The `factory-sandbox` environment is missing. */
  | "environment-missing"
  /** The environment does not keep custom branch policies with protected branches off. */
  | "environment-protected"
  /** The environment does not use custom branch policies. */
  | "environment-custom"
  /** The environment does not have exactly one deployment branch policy. */
  | "environment-policy"
  /** Its one branch policy uses a wildcard. */
  | "environment-wildcard"
  /** Its one branch policy does not name exactly `factory/sandbox`. */
  | "environment-policy-name"
  /** Its one branch policy is a tag policy, not a branch policy. */
  | "environment-policy-type";

/** Each refusal as the factory says it, one fixed phrase that never echoes the workflow. */
const REASONS: Readonly<Record<SandboxRefusal, string>> = {
  missing: "the sandbox workflow is missing at the head it is read at",
  differs: `the ${SANDBOX_BRANCH} copy of the sandbox workflow differs from the default branch's`,
  parse: "the sandbox workflow is not a YAML mapping",
  jobs: "the sandbox workflow must have exactly one job",
  permissions: "the sandbox workflow's permissions must be exactly { id-token: write }",
  "job-permissions": "a job must not set its own permissions",
  "job-uses": "a job must not call another workflow",
  container: "the sandbox workflow must not use a container or services",
  trigger: "the sandbox workflow must run only on workflow_dispatch",
  inputs: "the sandbox workflow must take no input, and pass no input it does not take",
  "runs-on": "runs-on must be a plain string from the fixed GitHub-hosted labels",
  environment: `the job must name the ${SANDBOX_ENVIRONMENT} environment`,
  strategy: "the sandbox workflow must not use a strategy or a matrix",
  always: "no step may run with always()",
  "continue-on-error": "no step may continue on error",
  "github-token": "the sandbox workflow must not use github.token",
  secrets: "the sandbox workflow must not use a secret",
  "github-event": "a run or env value must not read github.event",
  steps: "the sandbox workflow must have steps",
  "action-pin": "every uses: must be pinned at a full commit SHA",
  "action-allowed": "every action must be on the fixed allowlist",
  "action-yml": "an action's action.yml could not be read at its pinned SHA",
  "action-post": "an action declares a post: or post-if: step",
  "action-uses": "an action declares a nested uses:",
  "relay-missing": "the job's last step must be the relay action",
  "relay-last": "no step may follow the relay step",
  "relay-fork": "the relay step must use this repository's relay action",
  "relay-pin": `the relay step must pin a commit a ${RELAY_TAG_PATTERN} tag points at`,
  "cache-path": "a cache step's path: must be one of the fixed cache paths",
  mount: "the workflow may use only the fixed directories",
  "runner-path": "the workflow must not use a runner-internal directory",
  updates: "the branch must have a rule that blocks updates",
  deletions: "the branch must have a rule that blocks deletions",
  "force-pushes": "the branch must have a rule that blocks force pushes",
  bypass: "a ruleset's bypass list names someone other than admins",
  "environment-missing": `the ${SANDBOX_ENVIRONMENT} environment is missing`,
  "environment-protected": "the environment must keep protected branches out of its branch policy",
  "environment-custom": "the environment must use custom branch policies",
  "environment-policy": "the environment must have exactly one deployment branch policy",
  "environment-wildcard": "the environment's branch policy must not use a wildcard",
  "environment-policy-name": `the environment's branch policy must name exactly ${SANDBOX_BRANCH}`,
  "environment-policy-type":
    "the environment's branch policy must be a branch policy, not a tag one",
};

/** Why `refusal` refused the sandbox workflow, as one fixed phrase. */
export function sandboxRefusalReason(refusal: SandboxRefusal): string {
  return REASONS[refusal];
}

/** One rule that applies to a branch, as `GET /repos/{owner}/{repo}/rules/branches/{branch}` lists it. */
export interface BranchRule {
  type?: string;
}

/** One ruleset, as the list endpoint returns it: the list endpoints never carry `bypass_actors`. */
export interface RulesetSummary {
  id?: number;
  target?: string;
  enforcement?: string;
}

/** One bypass actor of a ruleset: who may skip it. */
export interface BypassActor {
  actor_id?: number | null;
  actor_type?: string;
}

/** One ruleset read by id: the only read that can return its bypass list. */
export interface Ruleset {
  bypass_actors?: readonly BypassActor[];
}

/**
 * Classic branch protection (`GET .../branches/{branch}/protection`): the settings that predate
 * rulesets. Only the fields that block updates, deletions and force pushes matter here.
 */
export interface ClassicProtection {
  /** Push restrictions: who may update the branch. Absent when everyone with write may. */
  restrictions?: unknown;
  allow_deletions?: { enabled?: boolean } | null;
  allow_force_pushes?: { enabled?: boolean } | null;
}

/** One environment, as `GET /repos/{owner}/{repo}/environments/{name}` returns it. */
export interface Environment {
  deployment_branch_policy?: {
    protected_branches?: boolean;
    custom_branch_policies?: boolean;
  } | null;
}

/** One deployment branch policy of an environment. */
export interface DeploymentBranchPolicy {
  name?: string;
  type?: string;
}

/** One tag of the repository. */
export interface Tag {
  name: string;
  commit: { sha: string };
}

/**
 * What the check reads from GitHub, one function per read, so the logic is pure and a test
 * injects the answers. `githubReads()` binds them to the App's Octokit.
 */
export interface WorkflowReads {
  /** The default branch and its head commit (`defaultBranchHead()` in `environment.ts`). */
  defaultBranchHead(ref: RepoRef): Promise<{ defaultBranch: string; commit: string }>;
  /** The head commit of `branch`: `GET /repos/{owner}/{repo}/commits/{ref}`. */
  branchHead(ref: RepoRef, branch: string): Promise<string>;
  /** `path`'s text at `sha`, or null where there is none: `GET /repos/{owner}/{repo}/contents/{path}`. */
  fileAt(ref: RepoRef, path: string, sha: string): Promise<string | null>;
  /** The rules that apply to `branch`: `GET /repos/{owner}/{repo}/rules/branches/{branch}`. */
  branchRules(ref: RepoRef, branch: string): Promise<readonly BranchRule[]>;
  /** The repository's rulesets: `GET /repos/{owner}/{repo}/rulesets`. */
  rulesets(ref: RepoRef): Promise<readonly RulesetSummary[]>;
  /** One ruleset by id: `GET /repos/{owner}/{repo}/rulesets/{ruleset_id}`. */
  ruleset(ref: RepoRef, id: number): Promise<Ruleset>;
  /** Classic branch protection, or null when there is none or the App cannot read it. */
  branchProtection(ref: RepoRef, branch: string): Promise<ClassicProtection | null>;
  /** One environment, or null when there is none: `GET /repos/{owner}/{repo}/environments/{name}`. */
  environment(ref: RepoRef, name: string): Promise<Environment | null>;
  /** An environment's deployment branch policies. */
  branchPolicies(ref: RepoRef, name: string): Promise<readonly DeploymentBranchPolicy[]>;
  /** The repository's tags: `GET /repos/{owner}/{repo}/tags`. */
  tags(ref: RepoRef): Promise<readonly Tag[]>;
}

/** The result of the check: the branch head SHA it passed on, or why it refused. */
export type SandboxCheck =
  | { ok: true; head: string }
  | { ok: false; refusal: SandboxRefusal; reason: string };

/** The refusal as the check returns it, with its fixed reason. */
function refuse(refusal: SandboxRefusal): SandboxCheck {
  return { ok: false, refusal, reason: sandboxRefusalReason(refusal) };
}

/** `path` without trailing slashes, so `/a/b/` and `/a/b` compare equal. */
function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Whether `value` is a plain object: not null, not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether the top-level `permissions` are exactly `{ id-token: write }`. */
function isTokenPermissions(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 1 && value["id-token"] === "write";
}

/** The environment a job names: a plain string, or a mapping with a `name`. */
function environmentName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.name === "string") return value.name;
  return undefined;
}

/** Why `trigger` is not the one `workflow_dispatch` with no inputs, or null when it is. */
function triggerRefusal(trigger: unknown): SandboxRefusal | null {
  if (typeof trigger === "string") return trigger === "workflow_dispatch" ? null : "trigger";
  if (Array.isArray(trigger)) {
    return trigger.length === 1 && trigger[0] === "workflow_dispatch" ? null : "trigger";
  }
  if (!isRecord(trigger)) return "trigger";
  const keys = Object.keys(trigger);
  if (keys.length !== 1 || keys[0] !== "workflow_dispatch") return "trigger";
  const value = trigger.workflow_dispatch;
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return "trigger";
  return Object.keys(value).length === 0 ? null : "inputs";
}

/**
 * Visits `value` and everything under it, with the key it sits under and its parent's key, and
 * returns the first refusal a visit finds.
 */
function scan(
  value: unknown,
  visit: (
    value: unknown,
    key: string | undefined,
    parentKey: string | undefined,
  ) => SandboxRefusal | null,
  key?: string,
  parentKey?: string,
): SandboxRefusal | null {
  const found = visit(value, key, parentKey);
  if (found !== null) return found;
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = scan(item, visit, undefined, key);
      if (nested !== null) return nested;
    }
  } else if (isRecord(value)) {
    for (const [childKey, child] of Object.entries(value)) {
      const nested = scan(child, visit, childKey, key);
      if (nested !== null) return nested;
    }
  }
  return null;
}

/** A `${{ strategy.… }}` or `${{ matrix.… }}` expression anywhere in a string. */
const STRATEGY_EXPRESSION = /\$\{\{[^}]*(?:strategy|matrix)/;

/** A whole `env` value that is one input reference: `${{ inputs.<name> }}`. */
const INPUT_REFERENCE = /^\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}$/;

/**
 * The first refusal among the workflow's `env` values: an input the workflow does not take, a
 * runner-internal directory, or a directory that is not fixed. A variable `MOUNT_ENV` names must
 * hold exactly its value. Any other value that starts with `/` may name several paths, as `PATH`
 * does (`<toolchain>/bin:$PATH`): each absolute path in it must be a fixed directory.
 */
function envRefusal(entries: readonly (readonly [string, unknown])[]): SandboxRefusal | null {
  for (const [name, value] of entries) {
    if (typeof value !== "string") continue;
    const input = INPUT_REFERENCE.exec(value);
    if (input !== null) {
      if (!SANDBOX_INPUTS.includes(input[1] ?? "")) return "inputs";
      continue;
    }
    if (!value.startsWith("/")) continue;
    const paths = value.split(":");
    if (paths.some((path) => path.startsWith("/") && isRunnerInternalPath(path))) {
      return "runner-path";
    }
    const fixed = MOUNT_ENV[name];
    if (fixed !== undefined) {
      if (withoutTrailingSlash(value) !== fixed) return "mount";
      continue;
    }
    if (!paths.every((path) => !path.startsWith("/") || isMountPath(path))) return "mount";
  }
  return null;
}

/** A `uses:` value split into the action (`owner/repo[/path]`) and its pinned SHA. */
interface Uses {
  action: string;
  sha: string;
}

/** `uses` split into its action and SHA, or null when it is not pinned at a full commit SHA. */
function parseUses(uses: string): Uses | null {
  const at = uses.lastIndexOf("@");
  if (at <= 0) return null;
  const sha = uses.slice(at + 1);
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  return { action: uses.slice(0, at), sha };
}

/** The repository and `action.yml` path an action's `uses:` names, or null when it names none. */
function actionYml(action: string): { ref: RepoRef; path: string } | null {
  const parts = action.split("/");
  const [owner, repo, ...rest] = parts;
  if (owner === undefined || owner === "" || repo === undefined || repo === "") return null;
  return {
    ref: { owner, repo },
    path: rest.length === 0 ? "action.yml" : `${rest.join("/")}/action.yml`,
  };
}

/** This repository's relay action, as a `uses:` names it without the ref. */
function relayAction(ref: RepoRef): string {
  return `${ref.owner}/${ref.repo}/${RELAY_ACTION_PATH}`;
}

/** Whether `action` names a relay action, this repository's or a fork's copy of it. */
function isRelayAction(action: string): boolean {
  return action === RELAY_ACTION_PATH || action.endsWith(`/${RELAY_ACTION_PATH}`);
}

/**
 * Why an action's `action.yml` may not be used, or null when it may: it must be readable, and
 * declare no `post:` or `post-if:` step and no nested `uses:`.
 */
function actionYmlRefusal(text: string | null): SandboxRefusal | null {
  if (text === null) return "action-yml";
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return "action-yml";
  }
  if (!isRecord(parsed)) return "action-yml";
  if ("post" in parsed || "post-if" in parsed) return "action-post";
  return scan(parsed, (_value, key) => (key === "uses" ? "action-uses" : null));
}

/**
 * The first refusal among the job's steps: each action pinned at a full SHA and on the allowlist,
 * each action's `action.yml` clean, the relay last and pinned at a relay tag, and each cache
 * `path:` fixed.
 */
async function stepsRefusal(
  reads: WorkflowReads,
  ref: RepoRef,
  steps: unknown,
): Promise<SandboxRefusal | null> {
  if (!Array.isArray(steps) || steps.length === 0) return "steps";

  const actions: { step: Record<string, unknown>; action: string; sha: string }[] = [];
  for (const step of steps) {
    if (!isRecord(step)) return "steps";
    if (typeof step.uses !== "string") continue;
    const uses = parseUses(step.uses);
    if (uses === null) return "action-pin";
    actions.push({ step, ...uses });
  }

  const relay = relayAction(ref);
  const relayAt = actions.findIndex((action) => isRelayAction(action.action));
  const found = actions[relayAt];
  if (found === undefined) return "relay-missing";
  if (steps.indexOf(found.step) !== steps.length - 1) return "relay-last";

  for (const action of actions) {
    if (action === found) continue;
    if (isRelayAction(action.action)) return "relay-fork";
    if (!isSandboxAction(action.action)) return "action-allowed";
  }
  if (found.action !== relay) return "relay-fork";

  const tags = await reads.tags(ref);
  if (!tags.some((tag) => isRelayTag(tag.name) && tag.commit.sha === found.sha)) return "relay-pin";

  for (const action of actions) {
    const yml = actionYml(action.action);
    if (yml === null) return "action-allowed";
    const refusal = actionYmlRefusal(await reads.fileAt(yml.ref, yml.path, action.sha));
    if (refusal !== null) return refusal;
  }

  for (const step of steps) {
    if (!isRecord(step) || !isRecord(step.with)) continue;
    const path = step.with.path;
    if (path === undefined) continue;
    if (typeof path !== "string") return "cache-path";
    const paths = path
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (paths.length === 0) return "cache-path";
    if (!paths.every((one) => isCachePath(one))) return "cache-path";
  }
  return null;
}

/**
 * The first refusal among the workflow's text, or null when it may be dispatched: one job, on a
 * fixed GitHub-hosted label, in the `factory-sandbox` environment, triggered only by
 * `workflow_dispatch`, with no credential or event text, only the allowlisted actions at full
 * SHAs, the relay last and pinned at a relay tag, and only the fixed directories.
 */
export async function lintSandboxWorkflow(
  reads: WorkflowReads,
  ref: RepoRef,
  text: string,
): Promise<SandboxRefusal | null> {
  let workflow: unknown;
  try {
    workflow = parseYaml(text);
  } catch {
    return "parse";
  }
  if (!isRecord(workflow)) return "parse";

  const jobs = workflow.jobs;
  if (!isRecord(jobs)) return "jobs";
  const names = Object.keys(jobs);
  const jobName = names[0];
  if (names.length !== 1 || jobName === undefined) return "jobs";
  const job = jobs[jobName];
  if (!isRecord(job)) return "jobs";

  if (!isTokenPermissions(workflow.permissions)) return "permissions";
  if ("permissions" in job) return "job-permissions";
  if ("uses" in job) return "job-uses";
  if ("container" in job || "services" in job) return "container";

  const trigger = triggerRefusal(workflow.on);
  if (trigger !== null) return trigger;

  const runsOn = job["runs-on"];
  if (typeof runsOn !== "string" || !isRunnerLabel(runsOn)) return "runs-on";

  if (environmentName(job.environment) !== SANDBOX_ENVIRONMENT) return "environment";

  const env: (readonly [string, unknown])[] = [];
  const scanned = scan(workflow, (value, key, parentKey) => {
    if (key === "env" && isRecord(value)) env.push(...Object.entries(value));
    if (key === "continue-on-error") return "continue-on-error";
    if (key === "strategy" || key === "matrix") return "strategy";
    if (typeof value !== "string") return null;
    if (value.includes("always()")) return "always";
    if (value.includes("github.token")) return "github-token";
    if (value.includes("secrets.")) return "secrets";
    if (STRATEGY_EXPRESSION.test(value)) return "strategy";
    if (
      (key === "run" || key === "env" || parentKey === "env") &&
      value.includes("${{ github.event")
    ) {
      return "github-event";
    }
    return null;
  });
  if (scanned !== null) return scanned;

  const mount = envRefusal(env);
  if (mount !== null) return mount;

  return await stepsRefusal(reads, ref, job.steps);
}

/**
 * The first refusal among the branch's protection, or null when it blocks updates, deletions and
 * force pushes and no ruleset bypass list names anyone but admins.
 *
 * The branch's rules (`rules/branches`) and classic branch protection are read, and each setting
 * is satisfied by either: a ruleset's `update`, `deletion` or `non_fast_forward` rule, or classic
 * protection's push restrictions, `allow_deletions: false` or `allow_force_pushes: false`. Classic
 * protection needs administration read; when the App has none, GitHub answers 403 and the read is
 * null, so only rulesets count.
 *
 * The list endpoints return no `bypass_actors`, so each active branch ruleset is read by id. An
 * absent bypass list is accepted, because GitHub returns it only to a caller with write access to
 * the ruleset, and the App holds administration read; a returned list is refused unless every
 * actor is an admin.
 */
export async function checkSandboxProtection(
  reads: WorkflowReads,
  ref: RepoRef,
): Promise<SandboxRefusal | null> {
  const rules = await reads.branchRules(ref, SANDBOX_BRANCH);
  const types = new Set(rules.map((rule) => rule.type));
  const classic = await reads.branchProtection(ref, SANDBOX_BRANCH);

  if (!types.has("update") && classic?.restrictions == null) return "updates";
  if (!types.has("deletion") && classic?.allow_deletions?.enabled !== false) return "deletions";
  if (!types.has("non_fast_forward") && classic?.allow_force_pushes?.enabled !== false) {
    return "force-pushes";
  }

  const listed = await reads.rulesets(ref);
  for (const summary of listed) {
    if (summary.enforcement !== "active") continue;
    if (summary.target !== undefined && summary.target !== "branch") continue;
    if (typeof summary.id !== "number") continue;
    const ruleset = await reads.ruleset(ref, summary.id);
    if (!(ruleset.bypass_actors ?? []).every((actor) => isAdminBypass(actor))) return "bypass";
  }
  return null;
}

/** The repository's admin role id, as a ruleset's `RepositoryRole` bypass actor names it. */
const ADMIN_ROLE_ID = 5;

/**
 * Whether `actor` is an admin: an organization admin (`OrganizationAdmin`, whose id is 1), or the
 * repository's admin role (`RepositoryRole`, whose id is 5; 1 to 4 are read to maintain). Any other
 * actor, a team, an integration or a deploy key, is refused.
 */
function isAdminBypass(actor: BypassActor): boolean {
  return (
    actor.actor_type === "OrganizationAdmin" ||
    (actor.actor_type === "RepositoryRole" && actor.actor_id === ADMIN_ROLE_ID)
  );
}

/**
 * The first refusal among the environment's branch policy, or null when `factory-sandbox` keeps
 * custom branch policies with protected branches off, and has exactly one policy that names
 * exactly `factory/sandbox`, with no wildcard, as a branch policy.
 */
export async function checkSandboxEnvironment(
  reads: WorkflowReads,
  ref: RepoRef,
): Promise<SandboxRefusal | null> {
  const environment = await reads.environment(ref, SANDBOX_ENVIRONMENT);
  if (environment === null) return "environment-missing";
  const policy = environment.deployment_branch_policy;
  if (policy === null || policy === undefined) return "environment-policy";
  if (policy.protected_branches !== false) return "environment-protected";
  if (policy.custom_branch_policies !== true) return "environment-custom";

  const policies = await reads.branchPolicies(ref, SANDBOX_ENVIRONMENT);
  if (policies.length !== 1) return "environment-policy";
  const only = policies[0];
  if (only === undefined) return "environment-policy";
  const name = only.name ?? "";
  if (/[*?[\]]/.test(name)) return "environment-wildcard";
  if (name !== SANDBOX_BRANCH) return "environment-policy-name";
  if (only.type !== "branch") return "environment-policy-type";
  return null;
}

/**
 * The check a step runs before anything is dispatched: both heads first, the two copies of the
 * workflow at their own SHAs, the byte compare, the lint, the branch and environment protection.
 * It returns the `factory/sandbox` head SHA it passed on, which the caller records and checks the
 * run's token against.
 */
export async function checkSandboxWorkflow(
  reads: WorkflowReads,
  ref: RepoRef,
): Promise<SandboxCheck> {
  const head = await reads.branchHead(ref, SANDBOX_BRANCH);
  const { commit: defaultHead } = await reads.defaultBranchHead(ref);

  const branchText = await reads.fileAt(ref, SANDBOX_WORKFLOW_PATH, head);
  const defaultText = await reads.fileAt(ref, SANDBOX_WORKFLOW_PATH, defaultHead);
  if (branchText === null || defaultText === null) return refuse("missing");
  if (branchText !== defaultText) return refuse("differs");

  const linted = await lintSandboxWorkflow(reads, ref, branchText);
  if (linted !== null) return refuse(linted);

  const protection = await checkSandboxProtection(reads, ref);
  if (protection !== null) return refuse(protection);

  const environment = await checkSandboxEnvironment(reads, ref);
  if (environment !== null) return refuse(environment);

  return { ok: true, head };
}

/**
 * `WorkflowReads` bound to the App's Octokit. Classic branch protection answers null on 403 (the
 * App has no administration read) and on 404 (the branch has none), so the rulesets alone decide;
 * any other error is thrown, so a broken read never passes as a refusal.
 */
export function githubReads(github: Octokit): WorkflowReads {
  return {
    defaultBranchHead: (ref) => defaultBranchHead(github, ref),
    branchHead: async (ref, branch) =>
      (await github.rest.repos.getCommit({ ...ref, ref: branch })).data.sha,
    fileAt: (ref, path, sha) => fileAt(github, ref, path, sha),
    branchRules: async (ref, branch) =>
      await github.paginate(github.rest.repos.getBranchRules, { ...ref, branch, per_page: 100 }),
    rulesets: async (ref) =>
      await github.paginate(github.rest.repos.getRepoRulesets, { ...ref, per_page: 100 }),
    ruleset: async (ref, id) =>
      (await github.rest.repos.getRepoRuleset({ ...ref, ruleset_id: id })).data,
    branchProtection: async (ref, branch) => {
      try {
        return (await github.rest.repos.getBranchProtection({ ...ref, branch })).data;
      } catch (error) {
        const status = httpStatus(error);
        if (status === 403 || status === 404) return null;
        throw error;
      }
    },
    environment: async (ref, name) => {
      try {
        return (await github.rest.repos.getEnvironment({ ...ref, environment_name: name })).data;
      } catch (error) {
        if (httpStatus(error) === 404) return null;
        throw error;
      }
    },
    branchPolicies: async (ref, name) =>
      await github.paginate(github.rest.repos.listDeploymentBranchPolicies, {
        ...ref,
        environment_name: name,
        per_page: 100,
      }),
    tags: async (ref) =>
      await github.paginate(github.rest.repos.listTags, { ...ref, per_page: 100 }),
  };
}
