/**
 * The sandbox workflow's fixed facts, read from no config: where the workflow lives, the branch
 * and environment it runs in, the release tags of the relay it ends with, what it may use, and the
 * mount contract its steps follow.
 *
 * A repository's config (`.agents/environment.json`) may choose whether an agent's sandbox runs
 * in a Cloudflare container or on the repository's own GitHub-hosted runner. It never says how
 * that runner's workflow is built: the workflow runs with the repository's Actions permissions,
 * so its shape is the factory's, the same in every repository.
 *
 * The workflow is read from the `factory/sandbox` branch at its head, and must be byte for byte
 * the default branch's copy (`runner/workflow-check.ts`). The lint there refuses a workflow that
 * breaks any fact below. The prepare step that fills the mount and the template a person merges
 * follow the same contract.
 */

/**
 * The workflow file, on the `factory/sandbox` branch and on the default branch. A change reaches
 * it through a pull request, and the branch's head is read by SHA, never by name.
 */
export const SANDBOX_WORKFLOW_PATH = ".github/workflows/factory-sandbox.yml";

/** The branch the workflow lives on, and the only branch the environment lets deploy. */
export const SANDBOX_BRANCH = "factory/sandbox";

/** The environment the workflow's one job names, whose branch policy pins it to `SANDBOX_BRANCH`. */
export const SANDBOX_ENVIRONMENT = "factory-sandbox";

/**
 * The relay's release tags, such as `sandbox-relay-v1`: the pattern a person protects (no one but
 * admins may push, delete or move a matching tag), and the only tags the relay step's pin may
 * point at. A pin at a commit no matching tag points at is refused, so a fork's commit cannot be
 * pinned.
 */
export const RELAY_TAG_PATTERN = "sandbox-relay-v*";
/** What every relay tag starts with: `RELAY_TAG_PATTERN` without its `*`. */
export const RELAY_TAG_PREFIX = "sandbox-relay-v";

/** Whether `tag` is a relay release tag, as `RELAY_TAG_PATTERN` names them. */
export function isRelayTag(tag: string): boolean {
  return tag.length > RELAY_TAG_PREFIX.length && tag.startsWith(RELAY_TAG_PREFIX);
}

/**
 * The relay action's path inside this repository. The workflow's last step uses it, pinned at a
 * commit a relay tag points at, so the workflow dials back to `/sandbox` through the relay that
 * shipped with that tag.
 */
export const RELAY_ACTION_PATH = ".github/actions/sandbox-relay";

/**
 * The sandbox workflow's template, beside the relay: what an adopting repository copies to
 * `SANDBOX_WORKFLOW_PATH`, editing only its setup steps. It passes the lint but for the relay's
 * pin, which a person sets once the first relay tag is cut.
 */
export const SANDBOX_TEMPLATE_PATH = `${RELAY_ACTION_PATH}/factory-sandbox.yml`;

/**
 * The actions the workflow may use, by `owner/repo[/path]`, without a ref: every `uses:` pins one
 * of these at a full commit SHA.
 *
 * `actions/checkout` and `actions/setup-node` are not here, and must never be: both declare
 * `post:` steps, which run after the relay has ended and would keep code running in the job after
 * the sandbox is gone. `actions/cache` itself is not here either: it saves the cache in a `post:`
 * step. Its two halves, `actions/cache/restore` and `actions/cache/save`, have none, so the
 * workflow calls them as ordinary steps.
 */
export const SANDBOX_ACTIONS = ["actions/cache/restore", "actions/cache/save"] as const;

const SANDBOX_ACTION_SET: ReadonlySet<string> = new Set(SANDBOX_ACTIONS);

/** Whether `action` (`owner/repo[/path]`, no ref) is one the workflow may use. */
export function isSandboxAction(action: string): boolean {
  return SANDBOX_ACTION_SET.has(action);
}

/**
 * The labels the workflow may name in `runs-on`: the GitHub-hosted Ubuntu images, as plain
 * strings. `ubuntu-latest` is not here, because it moves; neither is `self-hosted` or a larger
 * runner's label, because neither is the repository's own GitHub-hosted runner.
 */
export const RUNNER_LABELS = ["ubuntu-24.04", "ubuntu-22.04"] as const;

const RUNNER_LABEL_SET: ReadonlySet<string> = new Set(RUNNER_LABELS);

/** Whether `label` is a `runs-on` label the workflow may use. */
export function isRunnerLabel(label: string): boolean {
  return RUNNER_LABEL_SET.has(label);
}

/**
 * The mount contract. Every fixed directory is outside the runner's home (`RUNNER_HOME`), so
 * nothing a build writes sits in the runner's own work, temp, diagnostics or home directory, and
 * a step that writes to the repository's checkout cannot reach them.
 *
 * The toolchain is mounted read-only, and each directory a build writes is a writable copy the
 * cache saves and restores: Cargo's registry under `CARGO_HOME`, and the build's `target/`.
 */

/** The runner's home: no fixed directory may be at or inside it. */
export const RUNNER_HOME = "/home/runner";
/** The runner's work directory, where a job's checkout lives. */
export const RUNNER_WORK = `${RUNNER_HOME}/work`;
/** The runner's temp directory (`RUNNER_TEMP`). */
export const RUNNER_TEMP = `${RUNNER_WORK}/_temp`;
/** The runner's diagnostics directory, which holds its own logs. */
export const RUNNER_DIAG = `${RUNNER_HOME}/actions-runner/_diag`;

/**
 * The runner-internal directories: its home, work, temp and diagnostics directories. A fixed
 * directory may never be at or inside one, and a mount may never name one.
 */
export const RUNNER_INTERNAL_PATHS = [RUNNER_HOME, RUNNER_WORK, RUNNER_TEMP, RUNNER_DIAG] as const;

/** `path` without trailing slashes, so `/a/b/` and `/a/b` compare equal. */
function withoutTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Whether `path` is at or inside `directory`. */
function atOrInside(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

/**
 * Whether `path` is at or inside a runner-internal directory: the runner's home, work, temp or
 * diagnostics directory. The workflow may never mount one, and a fixed directory is never there.
 */
export function isRunnerInternalPath(path: string): boolean {
  const clean = withoutTrailingSlash(path);
  return RUNNER_INTERNAL_PATHS.some((internal) => atOrInside(clean, internal));
}

/** The toolchain's directory, mounted read-only: what the workflow sets `RUSTUP_HOME` to. */
export const RUSTUP_HOME = "/opt/factory-sandbox/toolchain";

/**
 * Cargo's home: a writable copy of the toolchain's cargo home, which holds `bin/` and the
 * registry. What the workflow sets `CARGO_HOME` to.
 */
export const CARGO_HOME = "/opt/factory-sandbox/cargo";

/** Cargo's registry under `CARGO_HOME`: a build writes it, so the cache saves and restores it. */
export const CARGO_REGISTRY = `${CARGO_HOME}/registry`;

/** The build's `target/` directory: a writable copy, cached between runs. */
export const CARGO_TARGET_DIR = "/opt/factory-sandbox/target";

/** The cache step's `path:` values, in order: Cargo's registry and the build's `target/`. */
export const CACHE_PATHS = [CARGO_REGISTRY, CARGO_TARGET_DIR] as const;

const CACHE_PATH_SET: ReadonlySet<string> = new Set(CACHE_PATHS);

/** Whether `path` is one of the cache step's fixed paths. */
export function isCachePath(path: string): boolean {
  return CACHE_PATH_SET.has(withoutTrailingSlash(path));
}

/**
 * The fixed directories the workflow may mount or point a variable at: the read-only toolchain,
 * Cargo's home and the build's `target/`. `CACHE_PATHS` are inside two of them.
 */
export const MOUNT_PATHS = [RUSTUP_HOME, CARGO_HOME, CARGO_TARGET_DIR] as const;

/** Whether `path` is one of the fixed directories, or inside one. */
export function isMountPath(path: string): boolean {
  const clean = withoutTrailingSlash(path);
  return MOUNT_PATHS.some((mount) => atOrInside(clean, mount));
}

/**
 * The environment variables the workflow sets to the fixed directories. A variable named here
 * must hold exactly this value; any other absolute path the workflow passes must still be one of
 * `MOUNT_PATHS`.
 */
export const MOUNT_ENV: Readonly<Record<string, string>> = {
  RUSTUP_HOME,
  CARGO_HOME,
  CARGO_TARGET_DIR,
};

/**
 * The inputs the workflow may take and pass on. It takes none today (`workflow_dispatch` with no
 * inputs), so an `${{ inputs.<name> }}` in its environment is refused. A later task that adds an
 * input adds it here in the same change.
 */
export const SANDBOX_INPUTS: readonly string[] = [];
