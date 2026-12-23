/**
 * A repository's own config: `.agents/environment.json` on its default branch. It holds what the
 * factory would otherwise hard-code for every project: the sandbox's backend, instance and build
 * limit, the checks a change must pass, the build cache, the pull request's title and body, the
 * issue labels, which comments re-run triage, the bug fast path, the agents' switches, the
 * review's scope and shadow mode. Its `setup` key names
 * a script the factory runs once on a clone of the default branch and then snapshots, so later
 * runs restore the set-up workspace instead of cloning and installing from nothing.
 *
 * Every key but `setup` is optional and defaults to the factory's own value, so a repository with
 * no file behaves as the factory always has. Only `setup`, `env` and `cache_key_files` are read
 * today: a run logs each other key the file sets as unread (`unreadConfigKeys()`). The file is read from the default branch only, never
 * from a sandbox or a pull request, and a deployment caps what it may ask for
 * (`DeploymentCaps`, README's Configuration section).
 */
import { z } from "zod";
import { fileAt, httpStatus, parseRepo, type Octokit, type RepoRef } from "./github.ts";
import { log } from "./log.ts";
import { patternError } from "./policy.ts";
import { chooseSandboxSource, type SandboxSource } from "./sandbox-start.ts";
import { SHARED_SKILL_FOLDER, SKILL_AGENTS, SKILLS_DIR } from "./skills.ts";
import type { StoredSnapshot } from "./snapshots.ts";

/** Where a repository defines its config, read from the default branch only. */
export const ENVIRONMENT_PATH = ".agents/environment.json";

/** The file's size cap, in UTF-8 bytes. */
export const MAX_ENVIRONMENT_BYTES = 16 * 1024;

/** Files the snapshot is keyed on even when the file names none: the common lockfiles. */
export const DEFAULT_CACHE_KEY_FILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "Cargo.lock",
] as const;

/**
 * After a failed build, runs go without the environment for an hour before trying it again: a
 * failure can be transient (a registry outage inside the setup, a slow snapshot).
 */
export const BUILD_RETRY_MS = 60 * 60 * 1000;
/** After the same build failed twice in a row, they wait a day. */
export const BUILD_RETRY_REPEATED_MS = 24 * 60 * 60 * 1000;

/** The instance types Cloudflare's containers offer (`ContainerStartupOptions.instance`). */
export const INSTANCE_NAMES = [
  "lite",
  "basic",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
] as const;

export type InstanceName = (typeof INSTANCE_NAMES)[number];

/**
 * What each named instance offers, in Cloudflare's published numbers: vCPU, MiB of memory and MiB
 * of disk. A deployment's cap (`FACTORY_MAX_INSTANCE`) names one of these, so a custom instance
 * can be checked against it.
 */
const INSTANCE_RESOURCES: Record<
  InstanceName,
  { vcpu: number; memory_mib: number; disk_mb: number }
> = {
  lite: { vcpu: 0.0625, memory_mib: 256, disk_mb: 2048 },
  basic: { vcpu: 0.25, memory_mib: 1024, disk_mb: 4096 },
  "standard-1": { vcpu: 0.5, memory_mib: 4096, disk_mb: 20480 },
  "standard-2": { vcpu: 1, memory_mib: 6144, disk_mb: 20480 },
  "standard-3": { vcpu: 2, memory_mib: 8192, disk_mb: 20480 },
  "standard-4": { vcpu: 4, memory_mib: 12288, disk_mb: 20480 },
};

/** Today's sandbox instance, sized for `vp run ready`: 1 vCPU, 6 GiB, 20 GB of disk. */
export const DEFAULT_INSTANCE: InstanceName = "standard-2";

/** Today's time limit for building an environment, in ms: 8 minutes. */
export const DEFAULT_BUILD_MS = 8 * 60 * 1000;
/** The shortest build limit a repository may ask for, in ms. */
export const MIN_BUILD_MS = 60 * 1000;
/**
 * The factory's ceiling on a build limit, in ms. It stays under the prepare step's 50 minutes, so
 * a build that runs out still leaves the step time to fall back and to record the failure. A
 * deployment caps it further (`FACTORY_MAX_BUILD_MS`).
 */
export const MAX_BUILD_MS = 45 * 60 * 1000;

/** Today's limit for one check, in ms: the 30 minutes `verify()` gives `vp run ready`. */
export const DEFAULT_CHECK_MS = 30 * 60 * 1000;
/** The shortest and longest limits a check may have, in ms. */
export const MIN_CHECK_MS = 60 * 1000;
export const MAX_CHECK_MS = 60 * 60 * 1000;

/**
 * Where a sandbox runs: Cloudflare's container (today's), or the repository's own GitHub-hosted
 * runner (which dispatches a Workflow on `factory/sandbox` and is dialled back by a relay). A
 * deployment allows the container unless its `FACTORY_SANDBOX_BACKENDS` binding allows more, so
 * the runner is always an explicit opt-in.
 */
export const SANDBOX_BACKENDS = ["container", "runner"] as const;

export type SandboxBackend = (typeof SANDBOX_BACKENDS)[number];

/** Today's backend: the Cloudflare container every agent starts. */
export const DEFAULT_SANDBOX_BACKEND: SandboxBackend = "container";

/** Today's limit on the runner jobs one repository's runs hold at once. */
export const DEFAULT_SANDBOX_MAX_JOBS = 4;
/** The smallest and largest runner job limit a repository may ask for. */
export const MIN_SANDBOX_MAX_JOBS = 1;
export const MAX_SANDBOX_MAX_JOBS = 8;

/** Today's limit for a sandbox to start, in ms: 10 minutes. */
export const DEFAULT_SANDBOX_START_MS = 10 * 60 * 1000;
/**
 * The shortest and longest start limits a repository may ask for, in ms. The longest stays under
 * the prepare step's 50 minutes, as `MAX_BUILD_MS` does.
 */
export const MIN_SANDBOX_START_MS = 60 * 1000;
export const MAX_SANDBOX_START_MS = 45 * 60 * 1000;

/** Most paths or lines one list may hold. */
const MAX_LIST = 16;

/**
 * Names the factory sets itself, or that change how every command runs: `GIT_*` carries the
 * clone token's config, `LD_*` and `BASH_ENV` would load code into every command.
 */
const RESERVED_ENV = new Set(["PATH", "HOME", "SHELL", "VP_HOME", "CI", "BASH_ENV", "ENV", "IFS"]);
const RESERVED_ENV_PREFIXES = ["GIT_", "LD_"];
/**
 * `env` is committed and logged, so a name that looks like a credential is refused: one with a
 * word (split on `_` and camelCase) like TOKEN or AUTH anywhere, or ending in KEY. Whole words
 * only, so AUTHOR, KEYBOARD and CACHE_KEY_PREFIX pass.
 */
const SECRET_WORDS = new Set([
  "TOKEN",
  "TOKENS",
  "SECRET",
  "SECRETS",
  "PASSWORD",
  "PASSWORDS",
  "PASSWD",
  "CREDENTIAL",
  "CREDENTIALS",
  "AUTH",
  "OAUTH",
  "AUTHTOKEN",
]);
const SECRET_LAST_WORDS = new Set(["KEY", "KEYS", "APIKEY"]);

function looksSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split("_")
    .filter((word) => word !== "");
  return (
    words.some((word) => SECRET_WORDS.has(word)) ||
    SECRET_LAST_WORDS.has(words[words.length - 1] ?? "")
  );
}

/** Why `name` cannot be an `env` variable, or null if it can. */
function envNameError(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return "must be a shell variable name";
  const upper = name.toUpperCase();
  if (RESERVED_ENV.has(upper)) return "is set by the factory";
  if (RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return "uses a reserved prefix (GIT_, LD_)";
  }
  if (looksSecret(name)) return "looks like a secret; env holds no credentials";
  return null;
}

/** Whether `path` is a path inside the repository, without empty, `.` or `..` segments. */
function repoPathOk(path: string): boolean {
  return (
    path !== "" &&
    path.length <= 200 &&
    !path.startsWith("/") &&
    !path.endsWith("/") &&
    !/[\0\\]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const repoPath = z
  .string()
  .min(1)
  .max(200)
  .refine(repoPathOk, "must be a relative path inside the repository");

/** A path to cache, where a trailing `/` names a directory, as `target/` does. */
const cachePath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (path) => repoPathOk(path.replace(/\/$/, "")),
    "must be a relative path inside the repository",
  );

/** Whether `value` is printable ASCII on one line, without leading or trailing spaces. */
function oneLine(value: string): boolean {
  return value === value.trim() && /^[\x20-\x7e]+$/.test(value);
}

/**
 * One of `triage.fast_path_paths`: a path pattern, as a board task's area holds one, such as
 * `crates/oxc_linter/**`. A directory ends in `/`; `*` and `?` match within one segment, and
 * `**` (a whole segment) any number of segments (`patternError()` in `src/policy.ts`).
 */
const areaPattern = z
  .string()
  .min(1)
  .max(200)
  .refine(oneLine, "must be one line of printable ASCII, without leading or trailing spaces")
  .superRefine((value, ctx) => {
    const error = patternError(value);
    if (error !== null) ctx.addIssue({ code: "custom", message: error });
  });

/**
 * A command the sandbox runs: one line of printable ASCII. It comes from the default branch, like
 * the setup, and runs in the sandbox without a token, so it is only held to what `exec` can run.
 */
const command = z
  .string()
  .min(1)
  .max(200)
  .refine(oneLine, "must be one line of printable ASCII, without leading or trailing spaces");

/** A line a pull request's body must hold, as written. */
const bodyLine = z
  .string()
  .min(1)
  .max(200)
  .refine(oneLine, "must be one line of printable ASCII, without leading or trailing spaces");

/**
 * A GitHub account login, as the API lists it: letters, digits and hyphens, and a bot's `[bot]`
 * suffix. The factory compares it with a commit's author and committer (`isAppCommit()`).
 */
const login = z
  .string()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/,
    "must be a GitHub login, like autofix-ci[bot]",
  );

/** An issue label's prefix, such as `P` or `A-`; the run appends the rest of the label. */
const labelPrefix = z
  .string()
  .min(1)
  .max(20)
  .refine(oneLine, "must be one line of printable ASCII, without leading or trailing spaces");

/** The folder of the triage agent's core skill when the repository's config names none. */
export const TRIAGE_SKILL_FOLDER = "triage";

/**
 * The folder `triage.skill` names: one folder directly under `.agents/skills/`, in lower case. It
 * may not be `shared` or another agent's folder, whose `SKILL.md` is that agent's core skill.
 */
const triageSkillFolder = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,62}$/,
    "must be one folder name under .agents/skills/, like factory-triage",
  )
  .refine(
    (folder) =>
      folder === TRIAGE_SKILL_FOLDER ||
      (folder !== SHARED_SKILL_FOLDER && !(SKILL_AGENTS as readonly string[]).includes(folder)),
    `must not be another agent's folder or ${SHARED_SKILL_FOLDER}`,
  );

/** The repository path of the triage agent's core skill in the folder `triage.skill` names. */
export function triageSkillPath(folder: string): string {
  return `${SKILLS_DIR}/${folder}/SKILL.md`;
}

/** A comment that re-runs triage, such as `/triage`. */
const slashCommand = z
  .string()
  .regex(/^\/[a-z][a-z0-9-]{0,30}$/, "must be a slash command, like /triage");

/** A sandbox instance: a named Cloudflare size, or the vCPU, memory and disk to ask for. */
const instanceSchema = z.union(
  [
    z.enum(INSTANCE_NAMES),
    z.strictObject({
      /** 4 is the largest named size's. */
      vcpu: z.number().min(0.0625).max(4),
      memory_mib: z.number().int().min(256).max(12288),
      disk_mb: z.number().int().min(2048).max(20480),
    }),
  ],
  {
    error: `must be a named size (${INSTANCE_NAMES.join(", ")}), or vcpu, memory_mib and disk_mb no larger than the largest`,
  },
);

export type Instance = z.infer<typeof instanceSchema>;

/** One of the factory's checks: the command, and how long it may run. */
const checkSchema = z.strictObject({
  command,
  timeout_ms: z.number().int().min(MIN_CHECK_MS).max(MAX_CHECK_MS).default(DEFAULT_CHECK_MS),
});

export type Check = z.infer<typeof checkSchema>;

/** Today's full check. */
const FULL_CHECK: Check = { command: "vp run ready", timeout_ms: DEFAULT_CHECK_MS };
/** Today's fix-round check: the repository's own `ready:changed`, when it has one. */
const FIX_CHECK: Check = { command: "vp run ready:changed", timeout_ms: DEFAULT_CHECK_MS };

/**
 * Every setting but the environment's own. Each is optional in the file and defaults to what the
 * factory hard-codes today, so a repository that names none behaves exactly as before.
 */
const configFields = {
  /**
   * The sandbox's instance, for the container backend only. A deployment caps it
   * (`FACTORY_MAX_INSTANCE`): an ask above the cap runs at the cap (`sandboxLimits()`).
   */
  instance: instanceSchema.default(DEFAULT_INSTANCE),
  /**
   * Time limit for building the environment, in ms. A deployment caps it further
   * (`FACTORY_MAX_BUILD_MS`).
   */
  build_timeout_ms: z.number().int().min(MIN_BUILD_MS).max(MAX_BUILD_MS).default(DEFAULT_BUILD_MS),
  /**
   * Where the sandbox runs, and the limits of that backend. `instance` and `build_cache` keep
   * their meaning for the container only. A deployment allows the container unless its
   * `FACTORY_SANDBOX_BACKENDS` binding allows more (`sandboxRefusal()`).
   */
  sandbox: z
    .strictObject({
      /** `container` (today's) or `runner`, the repository's own GitHub-hosted runner. */
      backend: z.enum(SANDBOX_BACKENDS).default(DEFAULT_SANDBOX_BACKEND),
      /** How many runner jobs the repository's runs hold at once. */
      max_jobs: z
        .number()
        .int()
        .min(MIN_SANDBOX_MAX_JOBS)
        .max(MAX_SANDBOX_MAX_JOBS)
        .default(DEFAULT_SANDBOX_MAX_JOBS),
      /** How long a sandbox may take to start, in ms. */
      start_timeout_ms: z
        .number()
        .int()
        .min(MIN_SANDBOX_START_MS)
        .max(MAX_SANDBOX_START_MS)
        .default(DEFAULT_SANDBOX_START_MS),
    })
    .default(() => ({
      backend: DEFAULT_SANDBOX_BACKEND,
      max_jobs: DEFAULT_SANDBOX_MAX_JOBS,
      start_timeout_ms: DEFAULT_SANDBOX_START_MS,
    })),
  /**
   * The checks a change must pass: the full one, and a fix round's. `verify()` runs the full
   * check, and the fix check on a fix round, each with its own time limit. The default fix check
   * runs only when the repository defines its `ready:changed` script, as today; else the full
   * check runs (`SandboxAgent.verify()`).
   */
  checks: z
    .strictObject({
      full: checkSchema.default(() => ({ ...FULL_CHECK })),
      fix: checkSchema.default(() => ({ ...FIX_CHECK })),
    })
    .default(() => ({ full: { ...FULL_CHECK }, fix: { ...FIX_CHECK } })),
  /**
   * The build cache a deployment keeps warm for the repository, for the container backend only:
   * the paths to store and restore, and the files whose contents key it. Empty caches nothing.
   */
  build_cache: z
    .strictObject({
      paths: z
        .array(cachePath)
        .max(MAX_LIST)
        .default(() => []),
      key_files: z
        .array(repoPath)
        .max(MAX_LIST)
        .default(() => []),
    })
    .default(() => ({ paths: [], key_files: [] })),
  /**
   * Logins of bots whose commits a factory branch tolerates beside the App's own, such as a
   * formatter bot that pushes to a pull request's branch. A commit the bot made through the API
   * (`isAppCommit()`) no longer refuses a fix round on a build or bump-deps branch; a person's
   * commit still does.
   */
  formatter_bots: z
    .array(login)
    .max(MAX_LIST)
    .default(() => []),
  /** The pull requests the factory opens. */
  pull_request: z
    .strictObject({
      /**
       * A regular expression the title must match; absent, the task's own title is used. The
       * factory fits the task's title into it: its literal prefix goes before the title, an
       * alternation using its first branch and an optional group left out (`buildPrTitle()`).
       */
      title_pattern: z
        .string()
        .min(1)
        .max(200)
        .refine(oneLine, "must be one line of printable ASCII")
        .refine((pattern) => {
          try {
            new RegExp(pattern);
            return true;
          } catch {
            return false;
          }
        }, "must be a regular expression")
        .nullable()
        .default(null),
      /** Lines the body must hold, such as a closing keyword or an AI disclosure. */
      body_lines: z
        .array(bodyLine)
        .max(MAX_LIST)
        .default(() => []),
    })
    .default(() => ({ title_pattern: null, body_lines: [] })),
  /** The repository's issue labels the run picks, by prefix. */
  labels: z
    .strictObject({
      /** Absent, the run picks no priority. */
      priority_prefix: labelPrefix.nullable().default(null),
      /** Absent, area labels come only from the skill's classification. */
      area_prefix: labelPrefix.nullable().default(null),
    })
    .default(() => ({ priority_prefix: null, area_prefix: null })),
  /** What re-runs triage on an issue, and how a bug reaches the build agent. */
  triage: z
    .strictObject({
      /** The comments that re-run triage on an unresolved issue. */
      rerun: z
        .strictObject({
          /** Comments whose text is exactly one of these, such as `/triage`. */
          commands: z
            .array(slashCommand)
            .max(8)
            .default(() => ["/triage"]),
          /** The author's reply on an issue labeled `triage: needs info`. */
          author_reply: z.boolean().default(true),
          /** Any other person's comment, judged by the model, as the bot the factory replaces. */
          any_comment: z.boolean().default(false),
        })
        .default(() => ({ commands: ["/triage"], author_reply: true, any_comment: false })),
      /**
       * Build an unassigned, reproduced, confidently diagnosed bug without waiting for a writer's
       * `plan: approved`. A person still merges the pull request. It never builds an issue the
       * App wrote, nor one carrying a `factory:` label (`fastPathAllowed()` in
       * `src/triage/labels.ts`): the factory's own reports wait for a person, as any other does.
       * `fast_path_paths` narrows it to the bugs whose files lie in those patterns, and
       * `fast_path_max_open` caps the unfinished fast-path boards; absent, every path counts and
       * no cap applies.
       */
      fast_path: z.boolean().default(false),
      /**
       * The path patterns a fast-path bug may touch, as a board task's area holds them, such as
       * `crates/oxc_linter/**`. Absent, every path counts. Set, it needs at least one entry: an
       * empty list is refused, so it cannot silently mean "no limit".
       */
      fast_path_paths: z.array(areaPattern).min(1).max(MAX_LIST).nullable().default(null),
      /** How many unfinished fast-path boards may be open at once; absent, no cap. */
      fast_path_max_open: z.number().int().min(1).max(20).nullable().default(null),
      /**
       * With it false, a feature request whose author can push gets its labels, but no comment and
       * no assignee. A command run still comments, and so does one that ends `triage: needs info`,
       * with its questions.
       */
      comment_on_writer_features: z.boolean().default(true),
      /** With it false, triage assigns nobody, and the comment says a maintainer decides. */
      assign_owners: z.boolean().default(true),
      /** Triage and record on the website, writing nothing to GitHub. */
      shadow: z.boolean().default(false),
      /**
       * The folder under `.agents/skills/` that holds the triage agent's core skill, its
       * `SKILL.md`. A repository whose `triage` folder another tool already uses, such as a bot it
       * runs beside the factory during a shadow week, names another folder here. The factory reads
       * only this folder's `SKILL.md`, and the extras folder stays `.agents/skills/triage/`.
       */
      skill: triageSkillFolder.default(TRIAGE_SKILL_FOLDER),
    })
    .default(() => ({
      rerun: { commands: ["/triage"], author_reply: true, any_comment: false },
      fast_path: false,
      fast_path_paths: null,
      fast_path_max_open: null,
      comment_on_writer_features: true,
      assign_owners: true,
      shadow: false,
      skill: TRIAGE_SKILL_FOLDER,
    })),
  /**
   * Which agents may act on the repository. Each agent defaults to on; self-filing defaults to
   * off.
   */
  agents: z
    .strictObject({
      build: z.boolean().default(true),
      /**
       * The weekly dependency upgrade the cron and `POST /run` start (`WeeklyWorkflow`, #208),
       * which the plan and build agents carry out: no agent of its own any more.
       */
      "bump-deps": z.boolean().default(true),
      captain: z.boolean().default(true),
      plan: z.boolean().default(true),
      rebase: z.boolean().default(true),
      review: z.boolean().default(true),
      triage: z.boolean().default(true),
      /**
       * Let the factory open `main:red`, `env:broken` and `idle` issues in this repository. The
       * factory's own failures (`build`, `plan`, `review`, `stuck` and `command`) always file in
       * its own repository, and the wait on a red default branch is always on. A person still
       * starts each run the issue would.
       */
      self_filing: z.boolean().default(false),
    })
    .default(() => ({
      build: true,
      "bump-deps": true,
      captain: true,
      plan: true,
      rebase: true,
      review: true,
      triage: true,
      self_filing: false,
    })),
  /** What the review agent handles. */
  review: z
    .strictObject({
      /** `all` reviews every pull request; `factory` only the factory's own. */
      scope: z.enum(["all", "factory"]).default("all"),
    })
    .default(() => ({ scope: "all" as const })),
};

/** The config without the environment's own keys: every setting's value, defaults filled. */
const configSchema = z.strictObject(configFields);

export type RepositoryConfig = z.infer<typeof configSchema>;

/**
 * Every key's default: what a repository's `.agents/environment.json` reads as for each key it
 * leaves out, `{}` included.
 */
export const DEFAULT_CONFIG: RepositoryConfig = configSchema.parse({});

/**
 * The config of a repository the factory does not serve, one with no `.agents/environment.json`
 * or an invalid one: every key's default, with every agent switched off, so no agent acts on it.
 */
export const UNSERVED_CONFIG: RepositoryConfig = {
  ...DEFAULT_CONFIG,
  // Shadow too, so a path that reads only `triage.shadow` writes nothing to an unserved repository.
  triage: { ...DEFAULT_CONFIG.triage, shadow: true },
  agents: Object.fromEntries(
    Object.keys(DEFAULT_CONFIG.agents).map((key) => [key, false]),
  ) as RepositoryConfig["agents"],
};

const environmentSchema = z.strictObject({
  /**
   * A bash script, run with `set -e` in the workspace on the default branch's commit. The runner
   * backend does not run it: the sandbox workflow's own setup steps took its place.
   */
  setup: z.string().min(1).max(8000),
  /** Non-secret variables for the setup and every later command in the sandbox. */
  env: z
    .record(z.string(), z.string().max(1000))
    .refine((env) => Object.keys(env).length <= 32, "at most 32 variables")
    .superRefine((env, ctx) => {
      for (const name of Object.keys(env)) {
        const error = envNameError(name);
        if (error) ctx.addIssue({ code: "custom", message: `${name} ${error}`, path: [name] });
      }
    })
    .optional(),
  /** Files whose contents the setup's result depends on, besides the default lockfiles. */
  cache_key_files: z.array(repoPath).max(MAX_LIST).optional(),
  ...configFields,
});

export type Environment = z.infer<typeof environmentSchema>;

export type ParsedEnvironment =
  | { ok: true; environment: Environment }
  | { ok: false; error: string };

/**
 * Config keys the factory once read and reads no more. A file that still sets one stays valid:
 * `parseEnvironment()` drops the key before the strict schema reads the file, so an older file
 * never leaves a repository unserved with every agent off, and `unreadConfigKeys()` names the key
 * in its warning. `self_filing_max_per_day` was the day's cap on self-filed issues, which is gone.
 */
export const RETIRED_CONFIG_KEYS: ReadonlySet<string> = new Set(["self_filing_max_per_day"]);

/** `json` without the keys `RETIRED_CONFIG_KEYS` lists, when it is an object; else as it is. */
function withoutRetiredKeys(json: unknown): unknown {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return json;
  return Object.fromEntries(Object.entries(json).filter(([key]) => !RETIRED_CONFIG_KEYS.has(key)));
}

/** Parses and validates the file's text. A retired key is dropped, not refused. */
export function parseEnvironment(text: string): ParsedEnvironment {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_ENVIRONMENT_BYTES) {
    return { ok: false, error: `${bytes} bytes, over the ${MAX_ENVIRONMENT_BYTES}-byte cap` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `not JSON: ${String(error)}` };
  }
  const parsed = environmentSchema.safeParse(withoutRetiredKeys(json));
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }
  return { ok: true, environment: parsed.data };
}

/**
 * The config keys the factory reads today. A file's other config keys are the ones nothing reads
 * yet, which `unreadConfigKeys()` names in its warning.
 */
const READ_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "instance",
  "build_timeout_ms",
  "checks",
  "formatter_bots",
  "pull_request",
  "labels",
  "triage",
]);

/**
 * The config keys the file's raw JSON names that nothing reads yet, and the retired keys it still
 * sets (`RETIRED_CONFIG_KEYS`), which nothing reads either. It reads the raw JSON, never the
 * parsed environment: `parseEnvironment()` fills every config key with its default and drops the
 * retired ones, so the parsed environment names them all on every run and a retired key never.
 * A file holding only the environment's own keys (`setup`, `env`, `cache_key_files`) names none.
 */
export function unreadConfigKeys(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  return Object.keys(raw).filter(
    (key) =>
      (Object.hasOwn(configFields, key) && !READ_CONFIG_KEYS.has(key)) ||
      RETIRED_CONFIG_KEYS.has(key),
  );
}

/** The files the snapshot key hashes: the defaults and the file's own, sorted, once each. */
export function cacheKeyFiles(environment: Pick<Environment, "cache_key_files">): string[] {
  return [...new Set([...DEFAULT_CACHE_KEY_FILES, ...(environment.cache_key_files ?? [])])].sort();
}

/**
 * What a deployment allows a repository's config to ask for, from its Worker bindings
 * (`FACTORY_MAX_*`, `FACTORY_SANDBOX_BACKENDS`, README's Configuration section). The factory caps
 * the repository's asks at these, so one deployment serves repositories with very different needs.
 */
export interface DeploymentCaps {
  /** The largest instance a repository may ask for; a bigger ask runs at this one. */
  maxInstance: InstanceName;
  /** The longest environment build, in ms. */
  maxBuildMs: number;
  /** The largest build cache the deployment stores for one repository, in bytes. */
  maxCacheBytes: number;
  /**
   * The sandbox backends a repository may ask for, in `SANDBOX_BACKENDS`'s order. It holds the
   * container alone unless the deployment's binding allows the runner too (`sandboxRefusal()`).
   */
  sandboxBackends: SandboxBackend[];
}

/** What a deployment that sets no cap binding allows: the largest standard instance, 30 minutes
 * of environment build, a cache that fits the sandbox's 20 GB disk, and the container only. */
export const DEFAULT_CAPS: DeploymentCaps = {
  maxInstance: "standard-4",
  maxBuildMs: 30 * 60 * 1000,
  maxCacheBytes: 20 * 1024 ** 3,
  sandboxBackends: [DEFAULT_SANDBOX_BACKEND],
};

/** The cap bindings the Worker reads, as `cloudflare.config.ts` sets them. */
export interface CapBindings {
  FACTORY_MAX_INSTANCE?: string;
  FACTORY_MAX_BUILD_MS?: string;
  FACTORY_MAX_CACHE_BYTES?: string;
  /** The sandbox backends a repository may ask for, comma separated, such as `container,runner`. */
  FACTORY_SANDBOX_BACKENDS?: string;
}

/**
 * The sandbox backends a `FACTORY_SANDBOX_BACKENDS` binding allows, in `SANDBOX_BACKENDS`'s order.
 * An absent, empty or invalid binding allows the container only, so the runner is always an
 * explicit opt-in and a mistyped restriction never turns it on.
 */
function sandboxBackendsOf(binding: string | undefined): SandboxBackend[] {
  const names = (binding ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const known = SANDBOX_BACKENDS as readonly string[];
  if (names.length === 0 || !names.every((name) => known.includes(name))) {
    return [DEFAULT_SANDBOX_BACKEND];
  }
  return SANDBOX_BACKENDS.filter((backend) => names.includes(backend));
}

/**
 * The deployment's caps, from its bindings. A binding that is absent, empty or not a value the
 * factory can enforce falls back to `DEFAULT_CAPS`; a build limit above `MAX_BUILD_MS` is cut to
 * it, so no cap lets a build outrun the prepare step.
 */
export function deploymentCaps(bindings: CapBindings): DeploymentCaps {
  const instance = bindings.FACTORY_MAX_INSTANCE?.trim();
  const buildMs = Number(bindings.FACTORY_MAX_BUILD_MS?.trim() ?? "");
  const cacheBytes = Number(bindings.FACTORY_MAX_CACHE_BYTES?.trim() ?? "");
  return {
    maxInstance: (INSTANCE_NAMES as readonly string[]).includes(instance ?? "")
      ? (instance as InstanceName)
      : DEFAULT_CAPS.maxInstance,
    maxBuildMs:
      Number.isInteger(buildMs) && buildMs >= MIN_BUILD_MS
        ? Math.min(buildMs, MAX_BUILD_MS)
        : DEFAULT_CAPS.maxBuildMs,
    maxCacheBytes:
      Number.isInteger(cacheBytes) && cacheBytes > 0 ? cacheBytes : DEFAULT_CAPS.maxCacheBytes,
    sandboxBackends: sandboxBackendsOf(bindings.FACTORY_SANDBOX_BACKENDS),
  };
}

/**
 * Why a repository's config asking for `backend` cannot run on this deployment, or null when it
 * can. The text is fixed for a given deployment, so a run can refuse with it as it is.
 */
export function sandboxRefusal(
  backend: SandboxBackend,
  caps: Pick<DeploymentCaps, "sandboxBackends">,
): string | null {
  if (caps.sandboxBackends.includes(backend)) return null;
  const allows = caps.sandboxBackends.join(", ") || DEFAULT_SANDBOX_BACKEND;
  return `the deployment does not allow the ${backend} sandbox backend (it allows ${allows})`;
}

/** Whether the deployment lets a repository run its sandbox on `backend` (`sandboxRefusal()`). */
export function sandboxAllowed(
  backend: SandboxBackend,
  caps: Pick<DeploymentCaps, "sandboxBackends">,
): boolean {
  return sandboxRefusal(backend, caps) === null;
}

/** The vCPU, memory and disk an instance asks for, named or custom. */
function instanceResources(instance: Instance): {
  vcpu: number;
  memory_mib: number;
  disk_mb: number;
} {
  return typeof instance === "string"
    ? INSTANCE_RESOURCES[instance]
    : { vcpu: instance.vcpu, memory_mib: instance.memory_mib, disk_mb: instance.disk_mb };
}

/**
 * What a repository's config asks the sandbox for, cut down to what its deployment allows: an
 * instance no larger than the cap (the cap's own when it is), and the build limit no longer than
 * the cap's.
 */
export function sandboxLimits(
  config: Pick<RepositoryConfig, "instance" | "build_timeout_ms">,
  caps: DeploymentCaps,
): { instance: Instance; buildMs: number } {
  const cap = INSTANCE_RESOURCES[caps.maxInstance];
  const asked = instanceResources(config.instance);
  const fits =
    asked.vcpu <= cap.vcpu && asked.memory_mib <= cap.memory_mib && asked.disk_mb <= cap.disk_mb;
  return {
    instance: fits ? config.instance : caps.maxInstance,
    buildMs: Math.min(config.build_timeout_ms, caps.maxBuildMs),
  };
}

/** What `prepare()` needs to build or restore a repository's environment. */
export interface EnvironmentRequest {
  environment: Environment;
  /** The default branch, which the restored workspace is moved to the head of. */
  defaultBranch: string;
  /** The default branch's commit the file was read from; the setup runs on it. */
  commit: string;
  /** Each of `cacheKeyFiles()`'s blob SHA at `commit`, or null where there is no such file. */
  cacheFiles: Record<string, string | null>;
}

/**
 * The environment snapshot's key. It changes with the tools snapshot's key (image and
 * bootstrap), the repository, the setup script, `env`, and the contents of the cache key files,
 * so a lockfile change rebuilds the snapshot. It does not change with other commits.
 */
export async function environmentKey(
  toolsKey: string,
  repo: string,
  request: Pick<EnvironmentRequest, "environment" | "cacheFiles">,
): Promise<string> {
  const { setup, env = {} } = request.environment;
  const input = JSON.stringify([
    toolsKey,
    repo,
    setup,
    Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(request.cacheFiles).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The registry name of a repository's environment snapshot, per agent class. */
export function environmentSnapshotName(agentSnapshotName: string, repo: string): string {
  return `${agentSnapshotName}:env:${repo}`;
}

/**
 * The last failed build of a repository's environment, of any kind (the setup, its time budget,
 * the snapshot, the restore), kept so runs do not retry it until its inputs change or its retry
 * window passes.
 */
export interface BuildFailure {
  key: string;
  at: number;
  /** Consecutive failures with this key. */
  count: number;
}

/** The failure to store after a build with `key` failed at `now`, given the stored one. */
export function recordBuildFailure(
  previous: BuildFailure | null,
  key: string,
  now: number,
): BuildFailure {
  return { key, at: now, count: previous?.key === key ? previous.count + 1 : 1 };
}

/** How long runs go without the environment after `failure`. */
export function buildRetryMs(failure: BuildFailure): number {
  return failure.count >= 2 ? BUILD_RETRY_REPEATED_MS : BUILD_RETRY_MS;
}

export type EnvironmentStart =
  | { action: "restore"; snapshot: StoredSnapshot }
  | { action: "build" }
  | { action: "skip"; reason: string }
  /** The runner backend, which has no snapshot to restore and none to build. */
  | { action: "runner" };

/**
 * Restore the repository's snapshot when it matches `key` and is under the age limit
 * (`chooseSandboxSource()`, which also ages it by the tools it was built on); otherwise build it,
 * unless a build with the same key failed within its retry window (`buildRetryMs()`).
 *
 * A sandbox on `backend`'s runner never restores and never builds: the workflow's own setup steps
 * took the environment's place, so `.agents/environment.json`'s `setup` is unused there and every
 * job starts from the runner's own image. Its `env` still applies.
 */
export function chooseEnvironmentStart(
  stored: StoredSnapshot | null,
  failure: BuildFailure | null,
  key: string,
  now: number,
  backend: SandboxBackend,
): EnvironmentStart {
  if (backend === "runner") return { action: "runner" };
  const source: SandboxSource = chooseSandboxSource(stored, key, now);
  if (source.from === "snapshot") return { action: "restore", snapshot: source.snapshot };
  if (failure?.key === key && now - failure.at < buildRetryMs(failure)) {
    return { action: "skip", reason: `the build failed ${failure.count} time(s) recently` };
  }
  return { action: "build" };
}

/** A git tree's entries by name, as the Trees API lists them (not recursively). */
export type TreeEntries = Map<string, { type: string; sha: string }>;

/**
 * Each path's blob SHA in the tree of `root` (a commit), or null where there is none, walking
 * one tree listing per directory on the way. `listTree` lists a tree by SHA. The Trees API lists
 * up to 100,000 entries per tree, where the contents API stops at 1,000, and never downloads
 * the files.
 */
export async function blobShasInTree(
  root: string,
  paths: string[],
  listTree: (sha: string) => Promise<TreeEntries>,
): Promise<Record<string, string | null>> {
  const trees = new Map<string, Promise<TreeEntries | null>>();
  const treeAt = (directory: string): Promise<TreeEntries | null> => {
    let tree = trees.get(directory);
    if (!tree) {
      const slash = directory.lastIndexOf("/");
      tree =
        directory === ""
          ? listTree(root)
          : treeAt(slash === -1 ? "" : directory.slice(0, slash)).then((parent) => {
              const entry = parent?.get(directory.slice(slash + 1));
              return entry?.type === "tree" ? listTree(entry.sha) : null;
            });
      trees.set(directory, tree);
    }
    return tree;
  };
  const shas: Record<string, string | null> = {};
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const tree = await treeAt(slash === -1 ? "" : path.slice(0, slash));
    const entry = tree?.get(path.slice(slash + 1));
    shas[path] = entry?.type === "blob" ? entry.sha : null;
  }
  return shas;
}

/**
 * The workspace's local git config keys a build leaves: what `git init`, `git remote add` and
 * a fetch write. A restored snapshot's later git commands carry the clone token, so the build
 * removes every other key the setup wrote (a `core.hooksPath`, an `http.proxy`, an
 * `include.path`) before snapshotting.
 */
const EXPECTED_GIT_CONFIG = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "remote.origin.url",
  "remote.origin.fetch",
]);

/** The keys of `git config --local --name-only --list` output a build must remove, once each. */
export function unexpectedGitConfig(names: string): string[] {
  const keys = names
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return [...new Set(keys.filter((key) => !EXPECTED_GIT_CONFIG.has(key.toLowerCase())))];
}

/** The repository's default branch and its head commit, through the GitHub API. */
export async function defaultBranchHead(
  github: Octokit,
  ref: RepoRef,
): Promise<{ defaultBranch: string; commit: string }> {
  const defaultBranch = (await github.rest.repos.get(ref)).data.default_branch;
  const commit = (await github.rest.repos.getBranch({ ...ref, branch: defaultBranch })).data.commit
    .sha;
  return { defaultBranch, commit };
}

/** A config file that parsed, and where it was read from. */
interface ReadConfig {
  environment: Environment;
  /** The file's JSON as it was written, before `parseEnvironment()` filled the defaults. */
  raw: unknown;
  defaultBranch: string;
  commit: string;
  ref: RepoRef;
}

/**
 * What the repository's `.agents/environment.json` at its default branch's head reads as: a file
 * that parsed, no file, or a file that does not parse (with why).
 */
type ConfigFile =
  | ({ status: "ok" } & ReadConfig)
  | { status: "missing"; commit: string | null }
  | { status: "invalid"; commit: string; error: string };

/**
 * The repository's config file at its default branch's head, through the GitHub API: never from a
 * sandbox or a pull request, so a pull request cannot change the config it is run with. A missing
 * file and an invalid one are logged (`environment-missing`, `environment-invalid`). A failed read
 * throws, so it never reads as a missing file.
 */
async function readConfigFile(github: Octokit, repo: string, runId: string): Promise<ConfigFile> {
  const ref = parseRepo(repo);
  let head: { defaultBranch: string; commit: string };
  try {
    head = await defaultBranchHead(github, ref);
  } catch (error) {
    // An empty repository has no default branch to read (404 on the branch, 409 on its contents),
    // and a repository deleted, renamed or no longer open to the App answers 404 too: none of them
    // has a config, so none is served. Any other failure throws, as a failed read must.
    const status = httpStatus(error);
    if (status !== 404 && status !== 409) throw error;
    log(
      "environment-missing",
      { runId, repo, path: ENVIRONMENT_PATH, commit: null, reason: "no default branch" },
      "warn",
    );
    return { status: "missing", commit: null };
  }
  const { defaultBranch, commit } = head;
  const text = await fileAt(github, ref, ENVIRONMENT_PATH, commit);
  if (text === null) {
    log("environment-missing", { runId, repo, path: ENVIRONMENT_PATH, commit }, "warn");
    return { status: "missing", commit };
  }
  const parsed = parseEnvironment(text);
  if (!parsed.ok) {
    log(
      "environment-invalid",
      { runId, repo, path: ENVIRONMENT_PATH, commit, error: parsed.error },
      "warn",
    );
    return { status: "invalid", commit, error: parsed.error };
  }
  // `parseEnvironment()` has accepted `text` as JSON, so this cannot throw.
  const raw: unknown = JSON.parse(text);
  return { status: "ok", environment: parsed.environment, raw, defaultBranch, commit, ref };
}

/**
 * Whether the repository has a valid config, and the config when it does: what decides whether the
 * factory serves it (`readServed()` in `./served.ts`). A failed read throws.
 */
export type ConfigRead =
  | { status: "ok"; config: RepositoryConfig }
  | { status: "missing" }
  | { status: "invalid"; error: string };

/** The repository's config (`ConfigRead`), as `readRepositoryConfig()` reads it. */
export async function readConfig(
  github: Octokit,
  repo: string,
  runId: string,
): Promise<ConfigRead> {
  const read = await readConfigFile(github, repo, runId);
  if (read.status === "missing") return { status: "missing" };
  if (read.status === "invalid") return { status: "invalid", error: read.error };
  return { status: "ok", config: read.environment };
}

/**
 * The repository's config (`RepositoryConfig`), from `ENVIRONMENT_PATH` at its default branch's
 * head through the GitHub API, for a step that needs it and not the environment snapshot
 * (`prepare()` reads that with `readEnvironment()`). A repository with no file, or an invalid
 * one, is not served: it gets `UNSERVED_CONFIG`, every agent off. A failed read throws, so the
 * step retries it and it never reads as either.
 */
export async function readRepositoryConfig(
  github: Octokit,
  repo: string,
  runId: string,
): Promise<RepositoryConfig> {
  const read = await readConfig(github, repo, runId);
  return read.status === "ok" ? read.config : UNSERVED_CONFIG;
}

/**
 * The repository's environment, from `ENVIRONMENT_PATH` at its default branch's head through the
 * GitHub API: never from a sandbox or a pull request, so a pull request cannot change the
 * environment it is reviewed in. Null when there is no file, or when it is invalid (logged), in
 * which case the run goes on as if there were none.
 */
export async function readEnvironment(
  github: Octokit,
  repo: string,
  runId: string,
): Promise<EnvironmentRequest | null> {
  const read = await readConfigFile(github, repo, runId);
  if (read.status !== "ok") return null;
  const unread = unreadConfigKeys(read.raw);
  if (unread.length > 0) {
    log(
      "environment-unread-keys",
      { runId, path: ENVIRONMENT_PATH, commit: read.commit, keys: unread },
      "warn",
    );
  }
  const cacheFiles = await blobShas(github, read.ref, read.commit, cacheKeyFiles(read.environment));
  log("environment-read", {
    runId,
    path: ENVIRONMENT_PATH,
    commit: read.commit,
    cacheFiles,
  });
  return {
    environment: read.environment,
    defaultBranch: read.defaultBranch,
    commit: read.commit,
    cacheFiles,
  };
}

/** Each path's blob SHA at `commit`, or null where there is none, without downloading files. */
async function blobShas(
  github: Octokit,
  ref: RepoRef,
  commit: string,
  paths: string[],
): Promise<Record<string, string | null>> {
  return blobShasInTree(commit, paths, async (sha) => {
    const { data } = await github.rest.git.getTree({ ...ref, tree_sha: sha });
    if (data.truncated) throw new Error(`The tree ${sha} is too large to list.`);
    const entries: TreeEntries = new Map();
    for (const entry of data.tree) {
      if (entry.path && entry.type && entry.sha) {
        entries.set(entry.path, { type: entry.type, sha: entry.sha });
      }
    }
    return entries;
  });
}
