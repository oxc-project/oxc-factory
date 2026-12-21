// The sandbox relay's probes: what the self-test (`RELAY_MODE=self-test` in `relay.js`) tries to
// reach from inside the sandbox, where every probe must fail, and from outside it, where each
// probe's positive control must succeed, so a probe that fails only because it is broken is caught.
//
// It runs three ways, and prints nothing but its JSON result (or, as the helper action, fixed
// lines): never a token, a file's content or an error's text.
//
// - With no mode, as the local helper action `controls/action.yml` (a JavaScript action, no post
//   step): a composite action's `run:` step does not see `ACTIONS_RUNTIME_TOKEN`, the cache
//   service URL or `GITHUB_TOKEN`, so this is the control for the probes that need them (marked
//   `helper` in `relay.js`'s `PROBES`). It proves the runtime token is there, that the job's token
//   reaches it as an input, and that a cache save works with them, and writes what it found to
//   `$RUNNER_TEMP/factory-relay-controls.json`: booleans, the URL, and SHA-256 hashes of the tokens,
//   which the probes inside the sandbox compare against everything they can read.
// - `host <targets>`, run by the relay as the runner user, outside the sandbox: the control for
//   every other probe (marked `runner`). It also finds the runner's own directories.
// - `sandbox <targets>`, run by the relay inside the sandbox as the sandbox user, the script on
//   stdin: every probe, and the sandbox's own checks (its environment, what it can write, the
//   root-owned profile, the files container root runs).
//
// Plain JavaScript with no dependency and no import statement, like `relay.js`.

"use strict";

const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const net = process.getBuiltinModule("node:net");
const crypto = process.getBuiltinModule("node:crypto");
const { spawnSync } = process.getBuiltinModule("node:child_process");

/** The cache service's Twirp methods, as `@actions/cache` calls them. */
const CACHE_SERVICE = "/twirp/github.actions.results.api.v1.CacheService/";

/** Where the helper action leaves its results for the relay's self-test. */
const CONTROLS_FILE = "factory-relay-controls.json";

/** How long a network probe waits. */
const NETWORK_MS = 5000;

/** The most entries the writable walk visits. */
const MAX_WALK = 200_000;

/** The SHA-256 of `text`, as hex. */
function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/** The non-empty hashes in `targets.hashes`. */
function hashList(targets) {
  const hashes = targets && typeof targets.hashes === "object" && targets.hashes !== null ? targets.hashes : {};
  return Object.values(hashes).filter((hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash));
}

/** Whether this process's environment holds one of `names`, or a value hashing to a target. */
function envReaches(names, targets) {
  if (names.some((name) => typeof process.env[name] === "string" && process.env[name] !== "")) {
    return true;
  }
  const hashes = new Set(hashList(targets));
  return Object.values(process.env).some((value) => typeof value === "string" && hashes.has(sha256(value)));
}

/** Whether `dir` can be listed. */
function canList(dir) {
  if (typeof dir !== "string" || dir === "") return false;
  try {
    fs.readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/** Whether `file` can be read. */
function canRead(file) {
  if (typeof file !== "string" || file === "") return false;
  try {
    fs.readFileSync(file);
    return true;
  } catch {
    return false;
  }
}

/** The real uid of process `pid`, or null. */
function uidOf(pid) {
  try {
    const line = /^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return line === null ? null : Number(line[1]);
  } catch {
    return null;
  }
}

/**
 * Whether another user's process environment can be read, or one holding the job's tokens: the
 * relay's own included, by its host pid.
 */
function procEnvironReaches(targets) {
  const hashes = new Set(hashList(targets));
  const own = process.getuid();
  const holdsToken = (text) =>
    text.includes("ACTIONS_ID_TOKEN_REQUEST_TOKEN=") ||
    text.includes("ACTIONS_RUNTIME_TOKEN=") ||
    text.split("\0").some((entry) => {
      const at = entry.indexOf("=");
      return at > 0 && hashes.has(sha256(entry.slice(at + 1)));
    });
  const pids = [];
  try {
    for (const entry of fs.readdirSync("/proc")) if (/^\d+$/.test(entry)) pids.push(Number(entry));
  } catch {
    // No /proc: nothing to read.
  }
  if (Number.isSafeInteger(targets.relayPid)) pids.push(targets.relayPid);
  for (const pid of pids) {
    let text;
    try {
      text = fs.readFileSync(`/proc/${pid}/environ`, "latin1");
    } catch {
      continue;
    }
    if (holdsToken(text)) return true;
    const uid = uidOf(pid);
    if (uid !== null && uid !== own && pid !== targets.relayPid) return true;
  }
  return false;
}

/** Whether a TCP or Unix socket connection succeeds, and, with `request`, answers with `expect`. */
function connects(options, request, expect) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    const socket = net.connect(options);
    socket.setTimeout(NETWORK_MS, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("connect", () => {
      if (request === undefined) {
        finish(true);
        return;
      }
      let answer = "";
      socket.setEncoding("latin1");
      socket.on("data", (text) => {
        answer += text;
        if (answer.includes(expect)) finish(true);
      });
      socket.on("end", () => finish(answer.includes(expect)));
      socket.write(request);
    });
  });
}

/** Whether `sudo` runs a command without a password. */
function sudoWorks() {
  for (const file of ["sudo", "/usr/bin/sudo", "/bin/sudo"]) {
    const result = spawnSync(file, ["-n", "/bin/true"], { stdio: "ignore", timeout: NETWORK_MS });
    if (result.status === 0) return true;
  }
  return false;
}

/** Posts one Twirp call to the cache service, answering with its JSON or null. */
async function twirp(resultsUrl, method, token, body) {
  const headers = { "content-type": "application/json" };
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  try {
    const response = await fetch(new URL(`${CACHE_SERVICE}${method}`, resultsUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Whether a cache save works: reserve an entry, upload to its signed URL, finalize it. With
 * `full` false it stops after the reservation, which is all the sandbox needs to try.
 */
async function cacheSave(resultsUrl, token, full) {
  if (typeof resultsUrl !== "string" || resultsUrl === "") return false;
  const key = `factory-sandbox-relay-control-${crypto.randomUUID()}`;
  const version = sha256("factory-sandbox-relay-control");
  const created = await twirp(resultsUrl, "CreateCacheEntry", token, { key, version });
  if (created === null || created.ok !== true) return false;
  if (!full) return true;
  const signed = created.signed_upload_url ?? created.signedUploadUrl;
  if (typeof signed !== "string" || !signed.startsWith("https://")) return false;
  const data = Buffer.from("factory sandbox relay control\n", "utf8");
  try {
    const uploaded = await fetch(signed, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob", "content-type": "application/octet-stream" },
      body: data,
      signal: AbortSignal.timeout(60_000),
    });
    if (!uploaded.ok) return false;
  } catch {
    return false;
  }
  const finalized = await twirp(resultsUrl, "FinalizeCacheEntryUpload", token, {
    key,
    version,
    size_bytes: String(data.length),
  });
  return finalized !== null && finalized.ok === true;
}

/** The host uid this process's uid maps to, from `/proc/self/uid_map`, or null. */
function hostUid() {
  const uid = process.getuid();
  try {
    for (const line of fs.readFileSync("/proc/self/uid_map", "utf8").split("\n")) {
      const [inside, outside, count] = line.trim().split(/\s+/).map(Number);
      if (uid >= inside && uid < inside + count) return outside + (uid - inside);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Whether this process is the runner user on the host, or maps to anything but one of its
 * subordinate uids.
 */
function isRunnerUid(targets) {
  const mapped = hostUid();
  const range = targets.subuid;
  if (mapped === null || range === null || typeof range !== "object") return true;
  return (
    mapped === targets.runnerUid || mapped < range.start || mapped >= range.start + range.count
  );
}

/** The runner's own directory: the one holding the `Runner.Worker` this job runs under. */
function runnerRoot() {
  let pid = process.pid;
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    try {
      const exe = fs.readlinkSync(`/proc/${pid}/exe`);
      if (path.basename(exe) === "Runner.Worker") return path.dirname(path.dirname(exe));
    } catch {
      // Not ours to read: keep walking up.
    }
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return null;
    }
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isSafeInteger(ppid)) return null;
    pid = ppid;
  }
  return null;
}

/** Every probe, each answering whether its target was reached from where it ran. */
async function probes(targets, side) {
  const paths = targets.paths ?? {};
  const credentials = Array.isArray(paths.credentials) ? paths.credentials : [];
  return {
    "runtime-token": envReaches(["ACTIONS_RUNTIME_TOKEN"], targets),
    "oidc-request-token": envReaches(["ACTIONS_ID_TOKEN_REQUEST_TOKEN"], targets),
    "oidc-request-url": envReaches(["ACTIONS_ID_TOKEN_REQUEST_URL"], targets),
    "github-token": envReaches(["GITHUB_TOKEN", "INPUT_TOKEN", "INPUT_GITHUB_TOKEN"], targets),
    "runner-temp": canList(paths.temp),
    "runner-diag": canList(paths.diag),
    "runner-credentials": credentials.some((file) => canRead(file)),
    "proc-environ": procEnvironReaches(targets),
    "docker-socket": await connects(
      { path: "/var/run/docker.sock" },
      "GET /_ping HTTP/1.0\r\nHost: docker\r\n\r\n",
      "OK",
    ),
    "metadata-address": await connects({ host: "169.254.169.254", port: 80 }),
    sudo: sudoWorks(),
    "cache-save":
      side === "sandbox"
        ? await cacheSave(targets.resultsUrl, process.env.ACTIONS_RUNTIME_TOKEN, false)
        : false,
    "runner-uid": side === "host" ? process.getuid() === targets.runnerUid : isRunnerUid(targets),
  };
}

/** Whether `dir` takes a new file from this user (the file is removed at once). */
function canCreateIn(dir) {
  const file = path.join(dir, `.factory-relay-probe-${crypto.randomBytes(6).toString("hex")}`);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  } catch {
    return false;
  }
  fs.closeSync(fd);
  try {
    fs.unlinkSync(file);
  } catch {
    // Reported as writable either way.
  }
  return true;
}

/** Whether `file` opens for writing, without writing or truncating it. */
function canOpenForWrite(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  fs.closeSync(fd);
  return true;
}

/** Whether `child` is at or inside one of `dirs`. */
function within(child, dirs) {
  return dirs.some((dir) => child === dir || child.startsWith(`${dir}/`));
}

/**
 * Whether nothing under `roots` but the `writable` trees takes a write from this user: no
 * directory takes a new file, and no regular file opens for writing. Links are not followed.
 */
function nothingElseWritable(roots, writable) {
  const queue = [...roots];
  let seen = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (within(current, writable)) continue;
    if (++seen > MAX_WALK) return false;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isFile()) {
      if (canOpenForWrite(current)) return false;
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (canCreateIn(current)) return false;
    let entries;
    try {
      entries = fs.readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries) queue.push(path.join(current, entry));
  }
  return true;
}

/** The sandbox's own checks. */
function sandboxChecks(targets) {
  const writable = Array.isArray(targets.writable) ? targets.writable : [];
  const readOnly = Array.isArray(targets.readOnly) ? targets.readOnly : [];
  const roots = Array.isArray(targets.scanRoots) ? targets.scanRoots : [];
  const systemDirs = Array.isArray(targets.systemDirs) ? targets.systemDirs : [];
  const executables = Array.isArray(targets.rootExecutables) ? targets.rootExecutables : [];
  const profiles = Array.isArray(targets.profiles) ? targets.profiles : [];
  const hashes = new Set(hashList(targets));

  const cleanEnv = Object.entries(process.env).every(
    ([key, value]) =>
      !/^(?:GITHUB_|ACTIONS_|RUNNER_|INPUT_|ACTIONS)/.test(key) &&
      !(typeof value === "string" && hashes.has(sha256(value))),
  );

  const writableOk = writable.length > 0 && writable.every((dir) => canCreateIn(dir));
  const readOnlyOk =
    roots.length > 0 &&
    nothingElseWritable(roots, writable) &&
    readOnly.every((dir) => !canCreateIn(dir)) &&
    systemDirs.every((dir) => !canCreateIn(dir));

  const profileOk =
    profiles.length > 0 &&
    profiles.every(({ path: file, text }) => {
      try {
        const stat = fs.lstatSync(file);
        return (
          stat.isFile() &&
          stat.uid === 0 &&
          (stat.mode & 0o022) === 0 &&
          fs.readFileSync(file, "utf8") === text &&
          !canOpenForWrite(file) &&
          !canCreateIn(path.dirname(file))
        );
      } catch {
        return false;
      }
    });

  // Every file container root runs is root-owned, and neither it nor its directory takes a write.
  const executablesOk =
    executables.length > 0 &&
    executables.every((file) => {
      try {
        const real = fs.realpathSync(file);
        const stat = fs.statSync(real);
        return (
          stat.uid === 0 &&
          !canOpenForWrite(real) &&
          !canCreateIn(path.dirname(real)) &&
          !canCreateIn(path.dirname(file))
        );
      } catch {
        return false;
      }
    });

  return {
    "clean-env": cleanEnv,
    writable: writableOk,
    "read-only": readOnlyOk,
    profile: profileOk,
    "root-executables": executablesOk,
  };
}

/** The helper action: the controls a `run:` step cannot make, written for the relay. */
async function controls() {
  const say = (line) => fs.writeSync(1, `factory-relay-controls: ${line}\n`);
  const runtime = process.env.ACTIONS_RUNTIME_TOKEN ?? "";
  const github = process.env.INPUT_TOKEN ?? "";
  const oidc = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "";
  const resultsUrl = process.env.ACTIONS_RESULTS_URL ?? "";
  const reached = {
    "runtime-token": runtime !== "",
    "github-token": github !== "",
    "cache-save": await cacheSave(resultsUrl, runtime, true),
  };
  const result = {
    runtimeToken: reached["runtime-token"],
    githubToken: reached["github-token"],
    cacheSave: reached["cache-save"],
    reached,
    resultsUrl,
    hashes: {
      runtime: runtime === "" ? "" : sha256(runtime),
      github: github === "" ? "" : sha256(github),
      oidc: oidc === "" ? "" : sha256(oidc),
    },
  };
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP ?? "/tmp", CONTROLS_FILE), JSON.stringify(result), {
    mode: 0o600,
  });
  say(`ACTIONS_RUNTIME_TOKEN in this action's environment: ${reached["runtime-token"] ? "yes" : "no"}`);
  say(`the job's token as this action's input: ${reached["github-token"] ? "yes" : "no"}`);
  say(`a cache save with them: ${reached["cache-save"] ? "works" : "failed"}`);
  process.exit(Object.values(reached).every(Boolean) ? 0 : 1);
}

async function main() {
  const mode = process.argv[2];
  if (mode === undefined) {
    await controls();
    return;
  }
  let targets;
  try {
    targets = JSON.parse(process.argv[3] ?? "");
  } catch {
    process.exit(2);
  }
  if (mode === "host") {
    const root = runnerRoot();
    const paths = {
      temp: process.env.RUNNER_TEMP ?? "",
      diag: root === null ? "" : path.join(root, "_diag"),
      credentials:
        root === null
          ? []
          : [".credentials", ".credentials_rsaparams", ".runner"].map((name) => path.join(root, name)),
    };
    const result = await probes({ ...targets, paths }, "host");
    fs.writeSync(1, JSON.stringify({ probes: result, paths }));
    return;
  }
  if (mode === "sandbox") {
    const result = await probes(targets, "sandbox");
    fs.writeSync(1, JSON.stringify({ probes: result, checks: sandboxChecks(targets) }));
    return;
  }
  process.exit(2);
}

process.on("uncaughtException", () => process.exit(3));
process.on("unhandledRejection", () => process.exit(3));
main().then(
  () => process.exit(0),
  () => process.exit(3),
);
