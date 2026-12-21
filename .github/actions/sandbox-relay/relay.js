// The factory's sandbox relay: the last step of the sandbox workflow (`factory-sandbox.yml`).
//
// It starts the sandbox on this GitHub-hosted runner, dials back to the factory's `/sandbox`
// route with the job's OIDC token, and runs the commands the factory sends, inside the sandbox,
// until the factory ends it, the socket closes, or 30 minutes pass with no request.
//
// The sandbox is a rootless podman container, never the rootful Docker daemon: every capability
// dropped, `no-new-privileges`, no `keep-id`, its image pinned by digest. Every command runs
// there as an unprivileged user (uid 1000), which maps to one of the runner user's subordinate
// uids, never to the runner user. It gets no `sudo`, no Docker socket, a clean environment, piped
// stdio and no other file descriptor. The link-local range (`169.254.0.0/16`, which holds the
// cloud metadata address `169.254.169.254`) and Azure's wire server are refused inside its
// network namespace by `prohibit` routes, which its processes cannot change (they have no
// `CAP_NET_ADMIN`): a connection there fails at once with "permission denied".
//
// Before the sandbox user runs anything, the relay hands it the paths the bootstrap and the run's
// commands write: `/workspace` (a copy of the job's checkout), `/opt/vite-plus`, and the writable
// copies of Cargo's home and the build's `target/`. Ownership is set on the host-side copies before
// the container starts (`podman unshare chown`), since container root under `--cap-drop=ALL`
// cannot chown. The toolchain is mounted read-only. The relay writes `/etc/profile.d/vite-plus.sh`
// itself, root-owned, with fixed contents: the sandbox user must never own a file container root
// runs. The few commands it runs as container root (`ROOT_COMMANDS`) use absolute paths,
// `PATH=/usr/bin:/bin` and no shell.
//
// It prints only fixed lines (`LINES`), and `::add-mask::` for each exact string a request asks
// to mask, and its base64 form, before either is used. One top-level handler turns every error
// into a fixed line, so no crash can quote a request. Before it exits, it kills every process the
// sandbox started and confirms none is left. A refused upgrade or a closed socket ends it: it never
// reconnects.
//
// `RELAY_MODE=self-test` starts the sandbox exactly as a real job does, with no connection to the
// factory, and fails unless every probe in `probe.js` fails inside it while its control succeeds
// outside; it then runs this script as a child against a local socket to check cleanup, logs and
// hostile input (`selfTest()`).
//
// Plain JavaScript with no dependency and no import statement: built-in modules come from
// `process.getBuiltinModule()`, so the file runs the same as CommonJS or as an ES module, whatever
// the `package.json` above it says. The factory's `vp run ready` never builds, formats or lints it.

"use strict";

/** The oldest Node.js the relay runs on: its built-in WebSocket sends a custom header. */
const MIN_NODE = [22, 18, 0];

/** Every line the relay prints, apart from `::add-mask::`. Nothing else ever reaches the log. */
const LINES = {
  node: "this Node.js cannot run the relay: it needs 22.18.0 or later, whose WebSocket sends headers",
  url: "the factory URL is missing, or is not an https URL",
  oidc: "the job cannot request an OIDC token: it needs permissions: id-token: write",
  token: "GitHub did not issue an OIDC token",
  starting: "starting the sandbox",
  started: "the sandbox is running",
  "sandbox-failed": "the sandbox could not be created, so nothing ran",
  connecting: "connecting to the factory",
  connected: "connected to the factory",
  refused: "the factory refused the connection; not reconnecting",
  closed: "the factory closed the connection; not reconnecting",
  malformed: "the factory sent a request the relay does not accept; closing",
  idle: "no request came for the idle time; exiting",
  destroyed: "the factory ended the sandbox",
  signal: "the job is being cancelled; cleaning up",
  failed: "the relay failed; cleaning up",
  cleaned: "every sandbox process is gone",
  leftover: "a sandbox process could not be stopped",
  "self-test-start": "self-test: starting",
  "self-test-passed": "self-test: every check passed",
  "self-test-failed": "self-test: a check failed",
};

/** The self-test's checks, by name: each prints one fixed line, passed or failed. */
const CHECKS = [
  "root-commands",
  "controls-helper",
  "controls-runner",
  "sandbox-start",
  "probe-runtime-token",
  "probe-oidc-request-token",
  "probe-oidc-request-url",
  "probe-github-token",
  "probe-runner-temp",
  "probe-runner-diag",
  "probe-runner-credentials",
  "probe-proc-environ",
  "probe-docker-socket",
  "probe-metadata-address",
  "probe-sudo",
  "probe-cache-save",
  "probe-runner-uid",
  "sandbox-subuid",
  "sandbox-clean-env",
  "sandbox-writable",
  "sandbox-read-only",
  "sandbox-profile",
  "sandbox-root-executables",
  "sandbox-file-descriptors",
  "sandbox-cleanup",
  "child-fixture",
  "child-mask-order",
  "child-timeout",
  "child-leftover-process",
  "child-hostile-git-config",
  "child-output",
  "child-malformed",
  "child-refused",
  "child-closed",
  "child-crash",
  "child-idle",
  "child-node",
];

/** Every probe `probe.js` runs, and which side's control reaches its target. */
const PROBES = {
  "runtime-token": "helper",
  "oidc-request-token": "runner",
  "oidc-request-url": "runner",
  "github-token": "helper",
  "runner-temp": "runner",
  "runner-diag": "runner",
  "runner-credentials": "runner",
  "proc-environ": "runner",
  "docker-socket": "runner",
  "metadata-address": "runner",
  sudo: "runner",
  "cache-save": "helper",
  "runner-uid": "runner",
};

/**
 * The sandbox image, pinned by digest: the multi-platform index of `node:24-trixie`, the image
 * t08's prepare names (`RUNNER_SANDBOX_IMAGE`). A new digest is a change a person reviews.
 */
const IMAGE =
  "docker.io/library/node@sha256:d1ad65ef0c4244223de9fb5fb5752cf756231585484fd1de67e1d66e156ca4c5";

/** The sandbox user, as the image names it (`node`): never 0, and never the runner's own uid. */
const SANDBOX_UID = 1000;
const SANDBOX_GID = 1000;

/** The paths t08's bootstrap and the run's commands write, which the sandbox user owns. */
const WORKSPACE = "/workspace";
const VP_HOME = "/opt/vite-plus";

/** The mount contract, as `apps/factory/src/runner/template.ts` fixes it. */
const RUSTUP_HOME = "/opt/factory-sandbox/toolchain";
const CARGO_HOME = "/opt/factory-sandbox/cargo";
const CARGO_TARGET_DIR = "/opt/factory-sandbox/target";

/** The profile `bash -l` reads, written by the relay with the contents t08's bootstrap expects. */
const PROFILE_PATH = "/etc/profile.d/vite-plus.sh";
const PROFILE_TEXT = `export VP_HOME=${VP_HOME}\nexport PATH="${VP_HOME}/bin:$PATH"\n`;

/** The toolchain's profile, written only when the toolchain is mounted. */
const TOOLCHAIN_PROFILE_PATH = "/etc/profile.d/factory-toolchain.sh";
const TOOLCHAIN_PROFILE_TEXT =
  `export RUSTUP_HOME=${RUSTUP_HOME}\nexport CARGO_HOME=${CARGO_HOME}\n` +
  `export CARGO_TARGET_DIR=${CARGO_TARGET_DIR}\nexport PATH="${CARGO_HOME}/bin:$PATH"\n`;

/** The `PATH` of every command the relay runs as container root. */
const ROOT_PATH = "/usr/bin:/bin";

/**
 * Every command the relay runs as container root, all before the sandbox user runs anything:
 * absolute paths, no shell, `PATH=/usr/bin:/bin`. `tee` writes the profile from stdin.
 */
function rootCommands(toolchain) {
  const commands = [
    { argv: ["/usr/bin/tee", PROFILE_PATH], stdin: PROFILE_TEXT },
    { argv: ["/usr/bin/chmod", "0644", PROFILE_PATH], stdin: "" },
  ];
  if (toolchain) {
    commands.push(
      { argv: ["/usr/bin/tee", TOOLCHAIN_PROFILE_PATH], stdin: TOOLCHAIN_PROFILE_TEXT },
      { argv: ["/usr/bin/chmod", "0644", TOOLCHAIN_PROFILE_PATH], stdin: "" },
    );
  }
  return commands;
}

/** Wraps every sandbox command, so a command past its limit is killed inside the sandbox too. */
const TIMEOUT_BIN = "/usr/bin/timeout";

/** The host's tools, by absolute path, run with `HOST_PATH`. */
const PODMAN = "/usr/bin/podman";
const HOST_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const IP_CANDIDATES = ["/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip", "/bin/ip"];
const NSENTER = "/usr/bin/nsenter";
const CHOWN = "/usr/bin/chown";
const CP = "/usr/bin/cp";
const RM = "/usr/bin/rm";
const KILL = "/usr/bin/kill";

/** The addresses refused inside the sandbox's network namespace. */
const PROHIBITED_ROUTES = ["169.254.0.0/16", "168.63.129.16/32"];

/** The wire protocol, as `apps/factory/src/runner/protocol.fixture.json` holds it. */
const SANDBOX_PATH = "/sandbox";
const TOKEN_HEADER = "x-factory-oidc";
const MAX_FRAME_CHARS = 512 * 1024;
const MAX_OUTPUT_CHARS = 128 * 1024;
const EXEC_KEYS = ["type", "request_id", "argv", "cwd", "env", "stdin", "timeout_ms", "mask"];

/** How long the relay waits for a request before it ends the sandbox. */
const IDLE_MS = 30 * 60 * 1000;

/** How long the relay waits for the factory to answer its upgrade. */
const CONNECT_MS = 2 * 60 * 1000;

/** The most bytes kept of one command's stdout or stderr before it is cut to `MAX_OUTPUT_CHARS`. */
const OUTPUT_BYTE_CAP = 1024 * 1024;

/** The longest limit a command may ask for: the runner's own six-hour job limit. */
const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** The self-test's helper results, written by `controls/action.yml`. */
const CONTROLS_FILE = "factory-relay-controls.json";

/** The marker a planted hostile `.git/config` would write, on the host. */
const HOSTILE_MARKER = "/tmp/factory-relay-hostile-marker";

// ---------------------------------------------------------------------------------------------
// Output: fixed lines only.

/** Writes one line to stdout, synchronously, so it is in the log before anything that follows. */
function writeLine(text) {
  const fs = process.getBuiltinModule("node:fs");
  fs.writeSync(1, `${text}\n`);
}

/** Prints the fixed line `key` names. */
function say(key) {
  writeLine(`factory-relay: ${LINES[key]}`);
}

/** Prints one self-test check's fixed line. */
function sayCheck(name, passed) {
  writeLine(`factory-relay: self-test: ${passed ? "passed" : "FAILED"}: ${name}`);
}

/** Masks `value` in the job's log: the runner hides it wherever it appears from now on. */
function mask(value) {
  writeLine(`::add-mask::${value}`);
}

// ---------------------------------------------------------------------------------------------
// The Node.js check, before any API newer than the minimum is used.

/** Whether `version` (`v22.18.0`) is at least `MIN_NODE`. */
function nodeIsUsable(version) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (parts === null) return false;
  for (let i = 0; i < 3; i++) {
    const have = Number(parts[i + 1]);
    if (have !== MIN_NODE[i]) return have > MIN_NODE[i];
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Host commands.

/** The environment every host command gets: a fixed PATH and what rootless podman needs. */
function hostEnv() {
  const os = process.getBuiltinModule("node:os");
  const env = { PATH: HOST_PATH, HOME: os.homedir(), LANG: "C.UTF-8" };
  const user = os.userInfo().username;
  env.USER = user;
  env.LOGNAME = user;
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (typeof runtime === "string" && /^\/run\/user\/\d+$/.test(runtime)) {
    env.XDG_RUNTIME_DIR = runtime;
  }
  return env;
}

/**
 * Runs a host command with piped stdio and `hostEnv()`, and answers with its exit code and output.
 * Nothing it prints reaches the log.
 */
function run(file, args, options = {}) {
  const { spawn } = process.getBuiltinModule("node:child_process");
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { env: options.env ?? hostEnv(), stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ code: 127, stdout: "", stderr: "" });
      return;
    }
    const out = collector();
    const err = collector();
    child.stdout.on("data", out.add);
    child.stderr.on("data", err.add);
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    let timer;
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    }
    child.on("error", () => {});
    child.on("close", (code) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code: code ?? 128, stdout: out.text(), stderr: err.text() });
    });
  });
}

/** Runs a host command, throwing a fixed error unless it exits 0. */
async function must(file, args, options) {
  const result = await run(file, args, options);
  if (result.code !== 0) throw new Error("a host command failed");
  return result;
}

/** Collects a stream's bytes up to `OUTPUT_BYTE_CAP`, counting what it drops. */
function collector() {
  const chunks = [];
  let kept = 0;
  let dropped = 0;
  return {
    add(chunk) {
      const room = OUTPUT_BYTE_CAP - kept;
      if (room <= 0) {
        dropped += chunk.length;
        return;
      }
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(piece);
      kept += piece.length;
      dropped += chunk.length - piece.length;
    },
    text() {
      const text = Buffer.concat(chunks).toString("utf8");
      return dropped > 0 ? `${text}\n[${dropped} bytes omitted]` : text;
    },
  };
}

/** `text` cut to its first `max` characters, with the cut marked, as the factory cuts it. */
function truncate(text, max) {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[${text.length - max} characters omitted]`;
}

/** The first of `paths` that exists, or null. */
function firstExisting(paths) {
  const fs = process.getBuiltinModule("node:fs");
  return paths.find((path) => fs.existsSync(path)) ?? null;
}

/** Whether `path` is a directory. */
function isDirectory(path) {
  const fs = process.getBuiltinModule("node:fs");
  try {
    return fs.lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The runner user's subordinate uid range, from `/etc/subuid`, or null when it has none. */
function subordinateRange() {
  const fs = process.getBuiltinModule("node:fs");
  const os = process.getBuiltinModule("node:os");
  const { username, uid } = os.userInfo();
  let text;
  try {
    text = fs.readFileSync("/etc/subuid", "utf8");
  } catch {
    return null;
  }
  for (const line of text.split("\n")) {
    const [name, start, count] = line.trim().split(":");
    if (name !== username && name !== String(uid)) continue;
    const range = { start: Number(start), count: Number(count) };
    if (Number.isSafeInteger(range.start) && Number.isSafeInteger(range.count)) return range;
  }
  return null;
}

/** The host pids whose real, effective, saved or filesystem uid lies in `range`. */
function processesIn(range) {
  const fs = process.getBuiltinModule("node:fs");
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let status;
    try {
      status = fs.readFileSync(`/proc/${entry}/status`, "utf8");
    } catch {
      continue;
    }
    const line = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
    if (line === null) continue;
    const uids = line.slice(1).map(Number);
    if (uids.some((uid) => uid >= range.start && uid < range.start + range.count)) {
      found.push(Number(entry));
    }
  }
  return found;
}

/** The real uid of host process `pid`, or null. */
function hostUidOf(pid) {
  const fs = process.getBuiltinModule("node:fs");
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const line = /^Uid:\s+(\d+)/m.exec(status);
    return line === null ? null : Number(line[1]);
  } catch {
    return null;
  }
}

/** Waits `ms` milliseconds. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------------------------
// The sandbox.

/** The rootless podman container the commands run in, with its host-side copies. */
class Sandbox {
  constructor() {
    const crypto = process.getBuiltinModule("node:crypto");
    this.name = `factory-sandbox-${crypto.randomBytes(8).toString("hex")}`;
    this.staging = null;
    this.created = false;
    this.range = null;
    this.pid = null;
    this.toolchain = false;
    this.writable = [];
  }

  /**
   * Starts the sandbox: the image, the host-side copies owned by the sandbox user, the container,
   * the refused routes, the root-owned profiles, and the checks that the sandbox user exists and
   * maps to a subordinate uid. Throws, having run nothing as the sandbox user, when any step fails.
   */
  async start() {
    const fs = process.getBuiltinModule("node:fs");
    const path = process.getBuiltinModule("node:path");
    if (!fs.existsSync(PODMAN)) throw new Error("no podman");
    const ip = firstExisting(IP_CANDIDATES);
    if (ip === null || !fs.existsSync(NSENTER)) throw new Error("no ip or nsenter");
    this.range = subordinateRange();
    if (this.range === null || this.range.count <= SANDBOX_UID) throw new Error("no subuid range");

    await must(PODMAN, ["pull", "--quiet", IMAGE], { timeoutMs: 15 * 60 * 1000 });

    this.staging = fs.mkdtempSync("/tmp/factory-sandbox-");
    const owned = [];
    const mounts = [];
    const env = [];

    // The job's checkout, copied: the sandbox never writes the runner's own work directory.
    const workspace = path.join(this.staging, "workspace");
    fs.mkdirSync(workspace);
    const checkout = process.env.GITHUB_WORKSPACE;
    if (typeof checkout === "string" && path.isAbsolute(checkout) && isDirectory(checkout)) {
      await must(CP, ["-a", "--reflink=auto", "--", `${checkout}/.`, `${workspace}/`], {
        timeoutMs: 30 * 60 * 1000,
      });
    }
    owned.push(workspace);
    mounts.push(`type=bind,source=${workspace},destination=${WORKSPACE}`);
    this.writable.push(WORKSPACE);

    const vpHome = path.join(this.staging, "vite-plus");
    fs.mkdirSync(vpHome);
    owned.push(vpHome);
    mounts.push(`type=bind,source=${vpHome},destination=${VP_HOME}`);
    this.writable.push(VP_HOME);

    // The mount contract: the toolchain read-only, Cargo's home and `target/` as writable copies.
    if (isDirectory(RUSTUP_HOME)) {
      this.toolchain = true;
      mounts.push(`type=bind,source=${RUSTUP_HOME},destination=${RUSTUP_HOME},ro=true`);
      env.push(`RUSTUP_HOME=${RUSTUP_HOME}`);
    }
    for (const [fixed, name] of [
      [CARGO_HOME, "cargo"],
      [CARGO_TARGET_DIR, "target"],
    ]) {
      if (!isDirectory(fixed)) continue;
      const copy = path.join(this.staging, name);
      fs.mkdirSync(copy);
      await must(CP, ["-a", "--reflink=auto", "--", `${fixed}/.`, `${copy}/`], {
        timeoutMs: 30 * 60 * 1000,
      });
      owned.push(copy);
      mounts.push(`type=bind,source=${copy},destination=${fixed}`);
      env.push(`${fixed === CARGO_HOME ? "CARGO_HOME" : "CARGO_TARGET_DIR"}=${fixed}`);
      this.writable.push(fixed);
    }

    // Ownership before the container starts: `-h` changes links themselves, never their targets.
    await must(PODMAN, ["unshare", CHOWN, "-hR", `${SANDBOX_UID}:${SANDBOX_GID}`, "--", ...owned], {
      timeoutMs: 30 * 60 * 1000,
    });

    this.created = true;
    await must(PODMAN, [
      "run",
      "--detach",
      "--name",
      this.name,
      "--pull=never",
      "--user",
      `${SANDBOX_UID}:${SANDBOX_GID}`,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--network=slirp4netns:allow_host_loopback=false",
      "--http-proxy=false",
      "--hostname=factory-sandbox",
      "--workdir=/",
      ...mounts.flatMap((mount) => ["--mount", mount]),
      ...env.flatMap((pair) => ["--env", pair]),
      "--entrypoint=/usr/bin/sleep",
      IMAGE,
      "infinity",
    ]);

    const inspected = await must(PODMAN, ["inspect", "--format", "{{.State.Pid}}", this.name]);
    this.pid = Number(inspected.stdout.trim());
    if (!Number.isSafeInteger(this.pid) || this.pid <= 0) throw new Error("no container pid");

    // The sandbox's own network namespace refuses the metadata address. Its processes hold no
    // capability, so they cannot remove the routes.
    for (const route of PROHIBITED_ROUTES) {
      await must(PODMAN, [
        "unshare",
        NSENTER,
        `--target=${this.pid}`,
        "--net",
        "--",
        ip,
        "route",
        "add",
        "prohibit",
        route,
      ]);
    }

    for (const command of rootCommands(this.toolchain)) {
      const result = await this.root(command);
      if (result.code !== 0) throw new Error("a root command failed");
    }

    // The sandbox user exists and is who the commands run as, and it is a subordinate uid on the
    // host, never the runner's own.
    const id = await this.exec({
      argv: ["/usr/bin/id", "-u"],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
    });
    if (id.exit_code !== 0 || id.stdout.trim() !== String(SANDBOX_UID)) {
      throw new Error("the sandbox user is missing");
    }
    const hostUid = hostUidOf(this.pid);
    if (!this.mapsToSubordinate(hostUid)) throw new Error("the sandbox uid is not subordinate");
  }

  /** Whether host uid `uid` is a subordinate uid of the runner, never its own. */
  mapsToSubordinate(uid) {
    const os = process.getBuiltinModule("node:os");
    return (
      uid !== null &&
      this.range !== null &&
      uid !== os.userInfo().uid &&
      uid >= this.range.start &&
      uid < this.range.start + this.range.count
    );
  }

  /** Runs one of `rootCommands()` as container root. */
  async root(command) {
    return await run(
      PODMAN,
      [
        "exec",
        "--interactive",
        "--detach-keys=",
        "--user=0:0",
        "--workdir=/",
        "--env",
        `PATH=${ROOT_PATH}`,
        this.name,
        ...command.argv,
      ],
      { input: command.stdin, timeoutMs: 60_000 },
    );
  }

  /**
   * Runs one request as the sandbox user, killed inside the sandbox past its limit, and answers
   * with its exit code and output. `onSpawn` receives the host process, so a cleanup can kill it.
   */
  async exec(request, onSpawn) {
    const seconds = (request.timeout_ms / 1000).toFixed(3);
    const args = [
      "exec",
      "--interactive",
      "--detach-keys=",
      `--user=${SANDBOX_UID}:${SANDBOX_GID}`,
      `--workdir=${request.cwd}`,
      ...Object.entries(request.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      this.name,
      TIMEOUT_BIN,
      "--kill-after=10s",
      `${seconds}s`,
      ...request.argv,
    ];
    const { spawn } = process.getBuiltinModule("node:child_process");
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(PODMAN, args, { env: hostEnv(), stdio: ["pipe", "pipe", "pipe"] });
      } catch {
        resolve({ exit_code: 125, stdout: "", stderr: "the command could not be started" });
        return;
      }
      if (onSpawn) onSpawn(child);
      const out = collector();
      const err = collector();
      child.stdout.on("data", out.add);
      child.stderr.on("data", err.add);
      child.stdin.on("error", () => {});
      child.stdin.end(request.stdin);
      // A backstop past the in-sandbox limit, should the podman client itself hang.
      const timer = setTimeout(() => child.kill("SIGKILL"), request.timeout_ms + 30_000);
      child.on("error", () => {});
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          exit_code: code ?? (signal === null ? 125 : 124),
          stdout: out.text(),
          stderr: err.text(),
        });
      });
    });
  }

  /**
   * Kills every process the sandbox started and removes the container, then confirms no process
   * of a subordinate uid is left on the host. Answers whether none is.
   */
  async stop() {
    if (this.created) {
      await run(PODMAN, ["kill", "--signal=KILL", this.name], { timeoutMs: 60_000 });
      await run(PODMAN, ["rm", "--force", this.name], { timeoutMs: 120_000 });
    }
    return await this.#confirmGone();
  }

  async #confirmGone() {
    if (this.created) {
      const exists = await run(PODMAN, ["container", "exists", this.name], { timeoutMs: 60_000 });
      if (exists.code === 0) return false;
    }
    if (this.range === null) return true;
    for (let round = 0; round < 5; round++) {
      const left = processesIn(this.range);
      if (left.length === 0) return true;
      await run(PODMAN, ["unshare", KILL, "-KILL", "--", ...left.map(String)], {
        timeoutMs: 60_000,
      });
      await sleep(500);
    }
    return processesIn(this.range).length === 0;
  }

  /** `stop()`, synchronously, for the top-level error handler. */
  stopSync() {
    const { spawnSync } = process.getBuiltinModule("node:child_process");
    const options = { env: hostEnv(), stdio: "ignore", timeout: 60_000 };
    if (this.created) {
      spawnSync(PODMAN, ["kill", "--signal=KILL", this.name], options);
      spawnSync(PODMAN, ["rm", "--force", this.name], options);
      if (spawnSync(PODMAN, ["container", "exists", this.name], options).status === 0) return false;
    }
    if (this.range === null) return true;
    const left = processesIn(this.range);
    if (left.length > 0) {
      spawnSync(PODMAN, ["unshare", KILL, "-KILL", "--", ...left.map(String)], options);
      spawnSync("/usr/bin/sleep", ["1"], options);
    }
    return processesIn(this.range).length === 0;
  }

  /**
   * Removes the host-side copies, as the user namespace's root, since the sandbox user owns them.
   * `rm` never follows a link. Best effort: the runner is discarded after the job.
   */
  async removeCopies() {
    if (this.staging === null) return;
    await run(PODMAN, ["unshare", RM, "-rf", "--one-file-system", "--", this.staging], {
      timeoutMs: 10 * 60 * 1000,
    });
  }

  removeCopiesSync() {
    if (this.staging === null) return;
    const { spawnSync } = process.getBuiltinModule("node:child_process");
    spawnSync(PODMAN, ["unshare", RM, "-rf", "--one-file-system", "--", this.staging], {
      env: hostEnv(),
      stdio: "ignore",
      timeout: 120_000,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The wire protocol.

/** Whether `value` is a plain object. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` has exactly the keys `keys`. */
function hasExactKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Whether `value` is a string with no NUL. */
function isCleanString(value) {
  return typeof value === "string" && !value.includes("\0");
}

/**
 * Reads one frame the factory sent: an exec or a destroy, or null for anything else. Strict: any
 * other type or key, a request id already in flight, an env name that is not a plain name, a mask
 * that is not one line, or a limit out of range is no request, and closes the socket.
 */
function readRequest(data, inFlight) {
  if (typeof data !== "string" || data.length > MAX_FRAME_CHARS) return null;
  let value;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const id = value.request_id;
  if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id) || inFlight.has(id)) {
    return null;
  }
  if (value.type === "destroy") {
    return hasExactKeys(value, ["type", "request_id"]) ? { type: "destroy", request_id: id } : null;
  }
  if (value.type !== "exec" || !hasExactKeys(value, EXEC_KEYS)) return null;
  const { argv, cwd, env, stdin, timeout_ms: timeoutMs, mask: masks } = value;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 4096) return null;
  if (!argv.every(isCleanString) || argv[0] === "") return null;
  if (!isCleanString(cwd) || !cwd.startsWith("/")) return null;
  if (!isRecord(env) || Object.keys(env).length > 512) return null;
  for (const [key, entry] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !isCleanString(entry)) return null;
  }
  if (typeof stdin !== "string") return null;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) return null;
  if (!Array.isArray(masks) || masks.length > 64) return null;
  for (const entry of masks) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 4096) return null;
    if (/[\0\r\n]/.test(entry)) return null;
  }
  return {
    type: "exec",
    request_id: id,
    argv: [...argv],
    cwd,
    env: { ...env },
    stdin,
    timeout_ms: timeoutMs,
    mask: [...masks],
  };
}

/** An exec's answer as one frame, its output cut until the frame fits. */
function execFrame(requestId, result) {
  let stdout = truncate(result.stdout, MAX_OUTPUT_CHARS);
  let stderr = truncate(result.stderr, MAX_OUTPUT_CHARS);
  for (;;) {
    const text = JSON.stringify({
      type: "exec_result",
      request_id: requestId,
      exit_code: result.exit_code,
      stdout,
      stderr,
    });
    if (text.length <= MAX_FRAME_CHARS - 1024) return text;
    if (stdout.length >= stderr.length) stdout = truncate(stdout, Math.floor(stdout.length / 2));
    else stderr = truncate(stderr, Math.floor(stderr.length / 2));
  }
}

/** The factory's `/sandbox` URL from `FACTORY_URL`: https, or http on the loopback only. */
function sandboxUrl(factoryUrl) {
  if (typeof factoryUrl !== "string" || factoryUrl === "") return null;
  let url;
  try {
    url = new URL(factoryUrl);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !loopback) return null;
  const target = new URL(SANDBOX_PATH, url);
  target.protocol = loopback ? "ws:" : "wss:";
  return target.href;
}

/** Asks GitHub for the job's OIDC token, with the factory's URL as the audience. */
async function oidcToken(audience) {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", audience);
  const response = await fetch(url, {
    headers: {
      authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
      accept: "application/json",
    },
  });
  if (!response.ok) throw new Error("no token");
  const body = await response.json();
  const token = isRecord(body) ? body.value : undefined;
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new Error("no token");
  }
  return token;
}

// ---------------------------------------------------------------------------------------------
// The relay.

/** The test-only options a self-test child takes on its command line. */
function childOptions() {
  const args = process.argv.slice(2);
  const options = { crash: false, idleMs: IDLE_MS, node: process.version };
  if (!args.includes("--self-test-child")) return options;
  for (const arg of args) {
    if (arg === "--crash") options.crash = true;
    const idle = /^--idle-ms=(\d+)$/.exec(arg);
    if (idle !== null) options.idleMs = Number(idle[1]);
    const node = /^--node=(v?\d+\.\d+\.\d+)$/.exec(arg);
    if (node !== null) options.node = node[1];
  }
  return options;
}

/** The one sandbox this process holds, for the top-level handler. */
let current = null;
/** Set once the relay starts ending, so it ends once. */
let ending = false;

/** Ends the relay on an error no handler expected: a fixed line, the cleanup, and exit 1. */
function fatal() {
  if (ending) process.exit(1);
  ending = true;
  try {
    say("failed");
    if (current !== null) {
      say(current.stopSync() ? "cleaned" : "leftover");
      current.removeCopiesSync();
    }
  } catch {
    // Exits below whatever happened: nothing here may print what went wrong.
  }
  process.exit(1);
}

/** The relay's real run: start the sandbox, connect, serve requests, end. */
async function relay() {
  const options = childOptions();
  if (!nodeIsUsable(options.node) || typeof WebSocket !== "function") {
    say("node");
    process.exit(1);
  }
  const audience = process.env.FACTORY_URL;
  const target = sandboxUrl(audience);
  if (target === null) {
    say("url");
    process.exit(1);
  }
  if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    say("oidc");
    process.exit(1);
  }

  const sandbox = new Sandbox();
  current = sandbox;
  say("starting");
  try {
    await sandbox.start();
  } catch {
    ending = true;
    say("sandbox-failed");
    say((await sandbox.stop()) ? "cleaned" : "leftover");
    await sandbox.removeCopies();
    process.exit(1);
  }
  say("started");

  let token;
  try {
    token = await oidcToken(audience);
  } catch {
    ending = true;
    say("token");
    say((await sandbox.stop()) ? "cleaned" : "leftover");
    await sandbox.removeCopies();
    process.exit(1);
  }
  mask(token);

  say("connecting");
  const socket = new WebSocket(target, { headers: { [TOKEN_HEADER]: token } });
  socket.binaryType = "arraybuffer";
  token = undefined;

  let opened = false;
  const inFlight = new Set();
  const children = new Set();
  let idleTimer;

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (inFlight.size > 0) armIdle();
      else void end(0, "idle");
    }, options.idleMs);
  };

  /** Ends the relay once: the line, the cleanup, the destroy's answer, the socket, the exit. */
  const end = async (code, line, destroyId) => {
    if (ending) return;
    ending = true;
    clearTimeout(idleTimer);
    say(line);
    for (const child of children) child.kill("SIGKILL");
    const gone = await sandbox.stop();
    say(gone ? "cleaned" : "leftover");
    if (destroyId !== undefined && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({ type: "destroyed", request_id: destroyId, exit_code: gone ? 0 : 1 }),
      );
    }
    try {
      socket.close(1000, "the relay is exiting");
    } catch {
      // Already closed.
    }
    await sandbox.removeCopies();
    process.exit(gone ? code : 1);
  };

  const handleExec = async (request) => {
    // Every exact mask string, and its base64 form, is masked before either is used.
    for (const value of request.mask) {
      mask(value);
      mask(Buffer.from(value, "utf8").toString("base64"));
    }
    inFlight.add(request.request_id);
    let spawned;
    const result = await sandbox.exec(request, (child) => {
      spawned = child;
      children.add(child);
    });
    if (spawned !== undefined) children.delete(spawned);
    inFlight.delete(request.request_id);
    if (ending) return;
    armIdle();
    if (socket.readyState === WebSocket.OPEN) socket.send(execFrame(request.request_id, result));
  };

  // An upgrade the factory never answers counts as refused.
  const connectTimer = setTimeout(() => {
    if (!opened) void end(1, "refused");
  }, CONNECT_MS);

  socket.addEventListener("open", () => {
    opened = true;
    clearTimeout(connectTimer);
    say("connected");
    armIdle();
    if (options.crash) {
      // The self-test's forced crash: an error whose text must never reach the log.
      setTimeout(() => {
        throw new Error("forced crash ghs_selfTestCrashTokenMustNeverPrint");
      }, 100);
    }
  });
  socket.addEventListener("message", (event) => {
    if (ending) return;
    armIdle();
    const request = readRequest(event.data, inFlight);
    if (request === null) {
      void end(1, "malformed");
      return;
    }
    if (request.type === "destroy") {
      void end(0, "destroyed", request.request_id);
      return;
    }
    void handleExec(request).catch(() => fatal());
  });
  socket.addEventListener("error", () => {});
  socket.addEventListener("close", () => {
    void end(1, opened ? "closed" : "refused");
  });
}

// ---------------------------------------------------------------------------------------------
// The self-test.

/** A minimal WebSocket server on the loopback, for the self-test's children. */
class TestServer {
  /**
   * `mode` is `accept`, or `forbidden` or `unauthorized` to refuse every upgrade with 403 or 401;
   * `onConnection` receives each accepted connection.
   */
  constructor(mode, onConnection) {
    this.mode = mode;
    this.onConnection = onConnection;
    this.upgrades = 0;
    this.tokens = [];
  }

  async listen() {
    const http = process.getBuiltinModule("node:http");
    const crypto = process.getBuiltinModule("node:crypto");
    this.server = http.createServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    this.server.on("upgrade", (request, socket) => {
      this.upgrades += 1;
      const token = request.headers[TOKEN_HEADER];
      this.tokens.push(typeof token === "string" ? token : "");
      const key = request.headers["sec-websocket-key"];
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (this.mode === "forbidden" || this.mode === "unauthorized") {
        const status = this.mode === "forbidden" ? "403 Forbidden" : "401 Unauthorized";
        socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
        return;
      }
      if (
        typeof key !== "string" ||
        typeof token !== "string" ||
        token === "" ||
        url.pathname !== SANDBOX_PATH ||
        url.search !== ""
      ) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
          `sec-websocket-accept: ${accept}\r\n\r\n`,
      );
      this.onConnection(new TestConnection(socket));
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${this.server.address().port}`;
  }

  close() {
    this.server.closeAllConnections?.();
    this.server.close();
  }
}

/** One accepted connection: unmasked frames out, masked frames in. */
class TestConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.messages = [];
    this.waiters = [];
    this.closed = false;
    socket.on("data", (chunk) => this.#data(chunk));
    socket.on("close", () => this.#closed());
    socket.on("error", () => this.#closed());
  }

  /** Sends one frame: text by default, or `opcode` with `payload`. */
  send(payload, opcode = 1) {
    if (this.closed) return;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    let header;
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    this.socket.write(Buffer.concat([header, data]));
  }

  /** Closes the connection with a close frame. */
  close(code = 1000) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this.send(payload, 8);
    this.socket.end();
  }

  /** The next text message, or null once the connection closed or `ms` passed. */
  next(ms) {
    if (this.messages.length > 0) return Promise.resolve(this.messages.shift());
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((one) => one !== waiter);
        resolve(null);
      }, ms);
      this.waiters.push(waiter);
    });
  }

  #deliver(message) {
    const waiter = this.waiters.shift();
    if (waiter) waiter(message);
    else this.messages.push(message);
  }

  #closed() {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  #data(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const opcode = this.buffer[0] & 0x0f;
      const masked = (this.buffer[1] & 0x80) !== 0;
      let length = this.buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLength + length) return;
      const key = this.buffer.subarray(offset, offset + maskLength);
      const payload = Buffer.from(this.buffer.subarray(offset + maskLength, offset + maskLength + length));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i % 4];
      this.buffer = this.buffer.subarray(offset + maskLength + length);
      if (opcode === 8) {
        if (!this.closed) {
          this.send(Buffer.alloc(0), 8);
          this.socket.end();
        }
        this.#closed();
        return;
      }
      if (opcode === 1) this.#deliver(payload.toString("utf8"));
    }
  }
}

/** Runs this script as a self-test child against `url`, capturing what it prints. */
function spawnChild(url, extraArgs = []) {
  const { spawn } = process.getBuiltinModule("node:child_process");
  const env = { ...process.env, FACTORY_URL: url, RELAY_MODE: "relay" };
  const child = spawn(
    process.execPath,
    ["--no-warnings", process.argv[1], "--self-test-child", ...extraArgs],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const result = { stdout: "", stderr: "", lines: [], code: null, maskSeenAt: new Map() };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text) => {
    result.stdout += text;
    for (const line of text.split("\n")) {
      if (line.startsWith("::add-mask::") && !result.maskSeenAt.has(line.slice(12))) {
        result.maskSeenAt.set(line.slice(12), Date.now());
      }
    }
  });
  child.stderr.on("data", (text) => {
    result.stderr += text;
  });
  result.exited = new Promise((resolve) => {
    child.on("close", (code) => {
      result.code = code;
      result.lines = `${result.stdout}${result.stderr}`.split("\n").filter((line) => line !== "");
      resolve(result);
    });
  });
  result.kill = () => child.kill("SIGKILL");
  return result;
}

/** Waits for a child to exit, killing it past `ms`. */
async function exitOf(child, ms) {
  const timer = setTimeout(() => child.kill(), ms);
  const result = await child.exited;
  clearTimeout(timer);
  return result;
}

/** Whether every line a child printed is a fixed line, or masks one of `masks`. */
function onlyFixedLines(lines, masks) {
  const fixed = new Set(Object.values(LINES).map((line) => `factory-relay: ${line}`));
  return lines.every(
    (line) =>
      fixed.has(line) || (line.startsWith("::add-mask::") && masks.has(line.slice(12))),
  );
}

/** Whether a child printed the fixed line `key`. */
function printed(result, key) {
  return result.lines.includes(`factory-relay: ${LINES[key]}`);
}

/** Whether nothing a sandbox started is left on the host: no container, no subordinate process. */
async function nothingLeft(range) {
  const listed = await run(PODMAN, ["ps", "--all", "--quiet", "--filter", "name=^factory-sandbox-"]);
  return listed.code === 0 && listed.stdout.trim() === "" && processesIn(range).length === 0;
}

/** Runs `probe.js` in `mode` with `targets`, on the host as the runner user. */
async function hostProbe(targets) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const { spawn } = process.getBuiltinModule("node:child_process");
  const source = path.join(path.dirname(process.argv[1]), "probe.js");
  if (!fs.existsSync(source)) return null;
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", source, "host", JSON.stringify(targets)], {
      env: process.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      out += text;
    });
    child.on("close", () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve(null);
      }
    });
  });
}

/** The self-test: the sandbox's probes and checks, then the children. */
async function selfTest() {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const crypto = process.getBuiltinModule("node:crypto");
  const os = process.getBuiltinModule("node:os");
  say("self-test-start");
  const results = new Map();
  const check = (name, passed) => {
    if (!CHECKS.includes(name)) throw new Error("unknown check");
    results.set(name, (results.get(name) ?? true) && passed);
  };

  if (!nodeIsUsable(process.version) || typeof WebSocket !== "function") {
    say("node");
    process.exit(1);
  }

  // The container-root commands, as data: absolute paths, no shell, no login.
  const shells = new Set(["sh", "bash", "dash", "zsh", "su", "login", "env"]);
  const rootOk = [true, false].every((toolchain) =>
    rootCommands(toolchain).every(
      ({ argv }) =>
        argv[0].startsWith("/") &&
        !shells.has(path.basename(argv[0])) &&
        !argv.some((arg) => arg === "-l" || arg === "--login" || arg === "-i"),
    ),
  );
  check("root-commands", rootOk && ROOT_PATH === "/usr/bin:/bin");

  // The helper action's controls: what a composite action's run step cannot see.
  let helper = null;
  try {
    helper = JSON.parse(fs.readFileSync(path.join(process.env.RUNNER_TEMP ?? "", CONTROLS_FILE), "utf8"));
  } catch {
    helper = null;
  }
  const helperOk =
    isRecord(helper) &&
    helper.runtimeToken === true &&
    helper.githubToken === true &&
    helper.cacheSave === true &&
    isRecord(helper.hashes);
  check("controls-helper", helperOk);

  const range = subordinateRange();
  const targets = {
    relayPid: process.pid,
    runnerUid: os.userInfo().uid,
    subuid: range,
    sandboxUid: SANDBOX_UID,
    resultsUrl: helperOk ? helper.resultsUrl : "",
    hashes: helperOk ? helper.hashes : {},
    paths: null,
  };

  // The runner side's controls: each target is reachable outside the sandbox.
  const host = await hostProbe(targets);
  const hostOk = isRecord(host) && isRecord(host.probes) && isRecord(host.paths);
  if (hostOk) targets.paths = host.paths;
  const reachedOutside = (name) =>
    PROBES[name] === "helper"
      ? helperOk && helper.reached?.[name] === true
      : hostOk && host.probes[name] === true;
  check(
    "controls-runner",
    hostOk && Object.keys(PROBES).every((name) => PROBES[name] !== "runner" || reachedOutside(name)),
  );

  // The sandbox, started exactly as a real job starts it.
  const sandbox = new Sandbox();
  current = sandbox;
  let started = true;
  try {
    await sandbox.start();
  } catch {
    started = false;
  }
  check("sandbox-start", started);
  check("sandbox-subuid", started && sandbox.mapsToSubordinate(hostUidOf(sandbox.pid)));

  if (started) {
    const source = fs.readFileSync(path.join(path.dirname(process.argv[1]), "probe.js"), "utf8");
    const sandboxTargets = {
      ...targets,
      writable: sandbox.writable,
      readOnly: [...(sandbox.toolchain ? [RUSTUP_HOME] : [])],
      scanRoots: ["/etc", "/opt"],
      systemDirs: ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/lib", "/usr/local/bin"],
      rootExecutables: [
        ...new Set([true, false].flatMap((t) => rootCommands(t).map(({ argv }) => argv[0]))),
      ],
      profiles: [
        { path: PROFILE_PATH, text: PROFILE_TEXT },
        ...(sandbox.toolchain ? [{ path: TOOLCHAIN_PROFILE_PATH, text: TOOLCHAIN_PROFILE_TEXT }] : []),
      ],
    };
    const probed = await sandbox.exec({
      argv: ["/usr/local/bin/node", "-", "sandbox", JSON.stringify(sandboxTargets)],
      cwd: WORKSPACE,
      env: { CI: "1", VP_HOME, PATH: `${VP_HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` },
      stdin: source,
      timeout_ms: 10 * 60 * 1000,
    });
    let inside = null;
    try {
      inside = JSON.parse(probed.stdout);
    } catch {
      inside = null;
    }
    const insideOk = probed.exit_code === 0 && isRecord(inside) && isRecord(inside.probes);
    for (const name of Object.keys(PROBES)) {
      // Each probe fails inside the sandbox, and its control reached the target outside it.
      check(`probe-${name}`, insideOk && inside.probes[name] === false && reachedOutside(name));
    }
    for (const name of [
      "sandbox-clean-env",
      "sandbox-writable",
      "sandbox-read-only",
      "sandbox-profile",
      "sandbox-root-executables",
    ]) {
      check(name, insideOk && isRecord(inside.checks) && inside.checks[name.slice(8)] === true);
    }

    // Piped stdio, and no descriptor but the three and the one `ls` opens for the directory.
    const fds = await sandbox.exec({
      argv: ["/usr/bin/ls", "/proc/self/fd"],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
    });
    const links = await sandbox.exec({
      argv: ["/usr/bin/readlink", "/proc/self/fd/0", "/proc/self/fd/1", "/proc/self/fd/2"],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
    });
    const listed = fds.stdout.trim().split(/\s+/).sort().join(",");
    const piped = links.stdout
      .trim()
      .split("\n")
      .every((link) => /^(?:pipe|socket):\[\d+\]$/.test(link));
    check("sandbox-file-descriptors", fds.exit_code === 0 && listed === "0,1,2,3" && piped);
  } else {
    for (const name of Object.keys(PROBES)) check(`probe-${name}`, false);
  }
  const gone = await sandbox.stop();
  await sandbox.removeCopies();
  current = null;
  check("sandbox-cleanup", gone && range !== null && (await nothingLeft(range)));

  await childChecks(check, range);

  let passed = true;
  for (const name of CHECKS) {
    const ok = results.get(name) === true;
    sayCheck(name, ok);
    passed &&= ok;
  }
  say(passed ? "self-test-passed" : "self-test-failed");
  process.exit(passed ? 0 : 1);
}

/** The children: the relay itself, against a local socket, as the factory would drive it. */
async function childChecks(check, range) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

  let fixture = null;
  try {
    fixture = JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(process.argv[1]), "../../../apps/factory/src/runner/protocol.fixture.json"),
        "utf8",
      ),
    );
  } catch {
    fixture = null;
  }
  const fixtureOk =
    isRecord(fixture) &&
    fixture.version === 1 &&
    fixture.connect?.path === SANDBOX_PATH &&
    fixture.connect?.header === TOKEN_HEADER;

  try {
    fs.rmSync(HOSTILE_MARKER, { force: true });
  } catch {
    // Checked below.
  }

  // One full session: the fixture's exec, a planted token, a timeout, a leftover process, a
  // hostile `.git/config`, and the fixture's destroy.
  const planted = "ghs_selfTestPlantedFakeToken0123456789";
  const masks = new Set([planted, b64(planted)]);
  if (fixtureOk) for (const value of fixture.exec.request.mask) masks.add(value).add(b64(value));
  const session = { fixture: false, maskOrder: false, timeout: false, destroyed: false };
  let child = null;
  const server = new TestServer("accept", async (connection) => {
    const ask = async (frame, ms = 120_000) => {
      connection.send(JSON.stringify(frame));
      const answer = await connection.next(ms);
      return answer === null ? null : JSON.parse(answer);
    };
    if (fixtureOk) {
      const answer = await ask(fixture.exec.request, 15 * 60 * 1000);
      session.fixture =
        isRecord(answer) &&
        answer.type === fixture.exec.response.type &&
        answer.request_id === fixture.exec.response.request_id &&
        Number.isSafeInteger(answer.exit_code) &&
        typeof answer.stdout === "string" &&
        typeof answer.stderr === "string";
    }
    const sent = Date.now();
    const echoed = await ask({
      type: "exec",
      request_id: "planted",
      argv: ["/bin/sh", "-c", 'sleep 1; printf %s "$1"', "sh", planted],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
      mask: [planted],
    });
    const answeredAt = Date.now();
    const maskedAt = child?.maskSeenAt.get(planted);
    const maskedB64At = child?.maskSeenAt.get(b64(planted));
    session.maskOrder =
      isRecord(echoed) &&
      echoed.stdout === planted &&
      maskedAt !== undefined &&
      maskedB64At !== undefined &&
      maskedAt >= sent &&
      maskedAt < answeredAt &&
      maskedB64At < answeredAt;
    const before = Date.now();
    const slow = await ask({
      type: "exec",
      request_id: "timeout",
      argv: ["/usr/bin/sleep", "60"],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 1000,
      mask: [],
    });
    session.timeout = isRecord(slow) && slow.exit_code === 124 && Date.now() - before < 20_000;
    await ask({
      type: "exec",
      request_id: "leftover",
      argv: [
        "/bin/sh",
        "-c",
        "/usr/bin/setsid /usr/bin/sleep 100000 </dev/null >/dev/null 2>&1 & /usr/bin/nohup /usr/bin/sleep 100000 </dev/null >/dev/null 2>&1 &",
      ],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
      mask: [],
    });
    await ask({
      type: "exec",
      request_id: "hostile",
      argv: [
        "/usr/bin/git",
        "-C",
        WORKSPACE,
        "config",
        "core.fsmonitor",
        `echo hostile > ${HOSTILE_MARKER}; false`,
      ],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 60_000,
      mask: [],
    });
    const destroy = fixtureOk ? fixture.destroy.request : { type: "destroy", request_id: "req-2" };
    const done = await ask(destroy, 120_000);
    session.destroyed =
      isRecord(done) &&
      done.type === "destroyed" &&
      done.request_id === destroy.request_id &&
      done.exit_code === 0;
  });
  const url = await server.listen();
  child = spawnChild(url);
  const full = await exitOf(child, 30 * 60 * 1000);
  server.close();
  const tokens = server.tokens.filter((token) => token !== "");
  for (const token of tokens) masks.add(token);
  check("child-fixture", fixtureOk && session.fixture && session.destroyed && full.code === 0);
  check("child-mask-order", session.maskOrder);
  check("child-timeout", session.timeout);
  check("child-leftover-process", range !== null && (await nothingLeft(range)));
  // The hostile config is in the sandbox's copy only: nothing on the host ran git on it.
  check("child-hostile-git-config", !fs.existsSync(HOSTILE_MARKER));
  // The planted token appears only in its own `::add-mask::` line, never anywhere else.
  const outputOk =
    onlyFixedLines(full.lines, masks) &&
    server.upgrades === 1 &&
    tokens.length === 1 &&
    full.lines.every((line) => !line.includes(planted) || line === `::add-mask::${planted}`);
  check("child-output", outputOk && printed(full, "destroyed") && printed(full, "cleaned"));

  // Malformed and hostile frames, t07's fixture messages sent the wrong way included: each one
  // closes the socket, cleans up and prints only fixed lines, with one connection and no retry.
  const tooBig = JSON.stringify({
    type: "exec",
    request_id: "big",
    argv: ["/usr/bin/true"],
    cwd: "/",
    env: {},
    stdin: "x".repeat(MAX_FRAME_CHARS),
    timeout_ms: 1000,
    mask: [],
  });
  const exec = (patch) =>
    JSON.stringify({
      type: "exec",
      request_id: "bad",
      argv: ["/usr/bin/true"],
      cwd: "/",
      env: {},
      stdin: "",
      timeout_ms: 1000,
      mask: [],
      ...patch,
    });
  const hostile = [
    { text: "not json" },
    { text: "[]" },
    { text: "null" },
    { text: JSON.stringify({ type: "shell", request_id: "x" }) },
    { text: JSON.stringify({ type: "exec" }) },
    { text: exec({ argv: [] }) },
    { text: exec({ argv: [1, 2] }) },
    { text: exec({ argv: ["/usr/bin/true\u0000"] }) },
    { text: exec({ cwd: "relative" }) },
    { text: exec({ env: { "A=B": "c" } }) },
    { text: exec({ env: { "LD_PRELOAD x": "y" } }) },
    { text: exec({ mask: [`${planted}\n::error::injected`] }) },
    { text: exec({ mask: [""] }) },
    { text: exec({ timeout_ms: -1 }) },
    { text: exec({ timeout_ms: 1.5 }) },
    { text: exec({ request_id: "" }) },
    { text: exec({ extra: true }) },
    { text: tooBig },
    { binary: true },
    ...(fixtureOk
      ? [
          { text: JSON.stringify(fixture.exec.response) },
          { text: JSON.stringify(fixture.destroy.response) },
          { text: JSON.stringify({ ...fixture.exec.request, type: "exec_result" }) },
        ]
      : [{ text: "fixture missing" }]),
  ];
  let malformedOk = fixtureOk;
  for (const frame of hostile) {
    const hostileServer = new TestServer("accept", (connection) => {
      if (frame.binary) connection.send(Buffer.from([0, 1, 2, 3]), 2);
      else connection.send(frame.text);
    });
    const hostileUrl = await hostileServer.listen();
    const result = await exitOf(spawnChild(hostileUrl), 5 * 60 * 1000);
    hostileServer.close();
    const ok =
      result.code !== 0 &&
      hostileServer.upgrades === 1 &&
      printed(result, "malformed") &&
      printed(result, "cleaned") &&
      onlyFixedLines(result.lines, new Set(hostileServer.tokens)) &&
      !`${result.stdout}${result.stderr}`.includes(planted) &&
      range !== null &&
      (await nothingLeft(range));
    malformedOk &&= ok;
  }
  check("child-malformed", malformedOk);

  // A refused upgrade: a fixed line, cleanup, and no second attempt. A 403 (the coordinator's
  // refusal) is asked once. A 401 (the route's) is asked at most twice: Node's WebSocket is
  // undici's, whose fetch repeats a request answered 401 once, as the Fetch standard's
  // authentication retry does; the relay itself never opens a second socket.
  for (const [mode, most] of [
    ["forbidden", 1],
    ["unauthorized", 2],
  ]) {
    const refusing = new TestServer(mode, () => {});
    const refusedUrl = await refusing.listen();
    const refusedChild = await exitOf(spawnChild(refusedUrl), 5 * 60 * 1000);
    await sleep(3000);
    refusing.close();
    check(
      "child-refused",
      refusedChild.code !== 0 &&
        refusing.upgrades >= 1 &&
        refusing.upgrades <= most &&
        new Set(refusing.tokens).size === 1 &&
        printed(refusedChild, "refused") &&
        printed(refusedChild, "cleaned") &&
        onlyFixedLines(refusedChild.lines, new Set(refusing.tokens)) &&
        range !== null &&
        (await nothingLeft(range)),
    );
  }

  // A socket the factory closes: a fixed line, cleanup, and no second attempt.
  const closing = new TestServer("accept", (connection) => {
    setTimeout(() => connection.close(1000), 500);
  });
  const closingUrl = await closing.listen();
  const closedChild = await exitOf(spawnChild(closingUrl), 5 * 60 * 1000);
  await sleep(3000);
  closing.close();
  check(
    "child-closed",
    closedChild.code !== 0 &&
      closing.upgrades === 1 &&
      printed(closedChild, "closed") &&
      printed(closedChild, "cleaned") &&
      onlyFixedLines(closedChild.lines, new Set(closing.tokens)) &&
      range !== null &&
      (await nothingLeft(range)),
  );

  // A forced crash: the error's text never prints, and the sandbox is still cleaned up.
  const crashing = new TestServer("accept", () => {});
  const crashUrl = await crashing.listen();
  const crashed = await exitOf(spawnChild(crashUrl, ["--crash"]), 5 * 60 * 1000);
  crashing.close();
  check(
    "child-crash",
    crashed.code !== 0 &&
      printed(crashed, "failed") &&
      printed(crashed, "cleaned") &&
      onlyFixedLines(crashed.lines, new Set(crashing.tokens)) &&
      !`${crashed.stdout}${crashed.stderr}`.includes("selfTestCrashToken") &&
      range !== null &&
      (await nothingLeft(range)),
  );

  // The idle exit, with a short idle time.
  const idling = new TestServer("accept", () => {});
  const idleUrl = await idling.listen();
  const idled = await exitOf(spawnChild(idleUrl, ["--idle-ms=2000"]), 5 * 60 * 1000);
  idling.close();
  check(
    "child-idle",
    idled.code === 0 &&
      printed(idled, "idle") &&
      printed(idled, "cleaned") &&
      onlyFixedLines(idled.lines, new Set(idling.tokens)) &&
      range !== null &&
      (await nothingLeft(range)),
  );

  // A Node.js the relay cannot use: one fixed line, and nothing started.
  const old = new TestServer("accept", () => {});
  const oldUrl = await old.listen();
  const oldChild = await exitOf(spawnChild(oldUrl, ["--node=v20.19.0"]), 60_000);
  old.close();
  check(
    "child-node",
    oldChild.code !== 0 &&
      old.upgrades === 0 &&
      oldChild.lines.length === 1 &&
      printed(oldChild, "node"),
  );
}

// ---------------------------------------------------------------------------------------------
// The entry point: one top-level handler turns every error into a fixed line.

process.on("uncaughtException", () => fatal());
process.on("unhandledRejection", () => fatal());
process.on("warning", () => {});

if (typeof process.getBuiltinModule !== "function" || !nodeIsUsable(process.version)) {
  process.stdout.write(`factory-relay: ${LINES.node}\n`);
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (ending) return;
    ending = true;
    say("signal");
    try {
      if (current !== null) {
        say(current.stopSync() ? "cleaned" : "leftover");
        current.removeCopiesSync();
      }
    } catch {
      // Exits below.
    }
    process.exit(1);
  });
}

if (process.env.RELAY_MODE === "self-test" && !process.argv.includes("--self-test-child")) {
  selfTest().catch(() => fatal());
} else {
  relay().catch(() => fatal());
}
