/**
 * A repository's build cache in R2: the paths its `.agents/environment.json` names under
 * `build_cache`, kept warm between runs (q3 of the issue that brought the factory to oxc).
 *
 * The environment build runs on a clone of the default branch and warms those paths after the
 * setup: it archives them, uploads the archive to the bucket once per environment key, and the
 * build removes them from the workspace before it snapshots, so they never enter a snapshot.
 * Every sandbox start restores the archive into the workspace before the agent runs. A failed or
 * missing upload, or a failed or missing restore, is logged and the run goes on without the
 * cache: nothing here fails a run.
 *
 * The sandbox holds no credentials and no route to R2, so the archive crosses the sandbox
 * boundary through `exec`, in parts: the Worker reads a part of the archive as base64 text, as
 * `git cat-file blob` sends a file, and writes one back the same way. A part is small enough to
 * stay well inside a Worker's memory, and an archive of any size crosses in as many parts as it
 * needs.
 */
import { truncateTail } from "./tools.ts";

/** How much of the archive one sandbox command moves: 8 MiB, about 11 MB of base64 text. */
export const CACHE_PART_BYTES = 8 * 1024 * 1024;

/** Where the sandbox keeps the archive: outside the workspace, so no snapshot holds it. */
export const CACHE_ARCHIVE = "/tmp/oxc-factory-build-cache.tar.gz";

/** The longest one cache command may run, in seconds. */
export const CACHE_COMMAND_TIMEOUT_S = 600;

/** How long a restore may take, in ms. Past it the run goes on without the cache. */
export const CACHE_RESTORE_MS = 10 * 60 * 1000;

/** Below this much time left, a transfer stops instead of starting another part. */
export const CACHE_MIN_MS = 10 * 1000;

/** The most characters of a command's error a result keeps. */
const REASON_CHARS = 300;

/**
 * The part of `R2Bucket` a build cache uses, so a test can stand in for it: the object's size,
 * a range of its bytes, and a multipart upload of a new object.
 */
export interface CacheBucket {
  /** The stored object's size, or null when the bucket holds no object under `key`. */
  head(key: string): Promise<{ size: number } | null>;
  /** `range.length` bytes of the object from `range.offset`, or null when it is gone. */
  get(
    key: string,
    range: { offset: number; length: number },
  ): Promise<{ bytes: Uint8Array } | null>;
  /** Starts an upload that stores a new object under `key`, replacing what was there. */
  createUpload(key: string): Promise<CacheUpload>;
}

/**
 * One archive's upload, part by part: R2 takes each part as a body of its own, so the Worker
 * never holds the whole archive, and an upload that stops leaves no object behind.
 */
export interface CacheUpload {
  /** Stores part `number`, counting from 1, and returns the tag that `complete` needs. */
  part(number: number, bytes: Uint8Array): Promise<string>;
  /** Stores the object from the parts it took, in this order. */
  complete(parts: { number: number; etag: string }[]): Promise<void>;
  /** Drops the upload, keeping no object. */
  abort(): Promise<void>;
}

/** One command in the sandbox, as the cache runs it. */
export type CacheExec = (
  argv: string[],
  options: { timeoutSeconds: number; stdin?: string; quietStdout?: boolean },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** What a warm or a restore works on: one sandbox, one bucket, one repository's key. */
export interface CacheTarget {
  /** Runs a command in the sandbox the run started. */
  exec: CacheExec;
  /** The deployment's build cache bucket. */
  bucket: CacheBucket;
  /** The repository, as `owner/name`. */
  repo: string;
  /** The environment key, which the archive is stored under (`environmentKey()`). */
  key: string;
  /** The workspace inside the sandbox the configured paths live in. */
  workspace: string;
  /**
   * Milliseconds left for the transfer, which it stops when too few are; a negative or zero
   * value means none. A restore counts down `CACHE_RESTORE_MS`, and a warm the build's own limit.
   */
  remainingMs: () => number;
  /**
   * How much of the archive one command moves. Production keeps `CACHE_PART_BYTES`, which is
   * over the 5 MiB R2 needs of a part that is not the last; a test passes less.
   */
  partBytes?: number;
}

/** What to warm: the configured paths, and the largest archive the deployment keeps. */
export interface WarmOptions extends CacheTarget {
  /** The repository's `build_cache.paths`, relative to `workspace`. */
  paths: string[];
  /** The deployment's `FACTORY_MAX_CACHE_BYTES`: the largest archive it stores. */
  maxBytes: number;
}

/** What a warm did, for the log. */
export type WarmOutcome =
  | { status: "uploaded"; bytes: number; parts: number }
  /** The bucket already held this key's archive, so nothing was written. */
  | { status: "stored"; bytes: number }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

/** What a restore did, for the log. */
export type RestoreOutcome =
  | { status: "restored"; bytes: number }
  | { status: "missing" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

/**
 * The R2 object key of a repository's build cache: the environment key, so the cache changes
 * exactly when the environment snapshot does, and one repository never reads another's.
 */
export function buildCacheObjectKey(repo: string, key: string): string {
  return `build-cache/${repo}/${key}.tar.gz`;
}

/** Whether an archive of `bytes` fits what the deployment keeps: a positive size, at most it. */
export function cacheFits(bytes: number, maxBytes: number): boolean {
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxBytes;
}

/** How many parts an archive of `bytes` crosses in, at most `partBytes` each. */
export function cachePartCount(bytes: number, partBytes = CACHE_PART_BYTES): number {
  if (!(bytes > 0) || !(partBytes > 0)) return 0;
  return Math.ceil(bytes / partBytes);
}

/** How many bytes the part at `index` of an archive of `bytes` holds. */
export function cachePartLength(
  bytes: number,
  index: number,
  partBytes = CACHE_PART_BYTES,
): number {
  return Math.max(0, Math.min(partBytes, bytes - index * partBytes));
}

/** The size `stat -c %s` printed, or null when it printed anything else. */
export function parseCacheBytes(stdout: string): number | null {
  const text = stdout.trim();
  if (!/^\d+$/.test(text)) return null;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** A restore's budget: `remainingMs()` counts down from `ms`, and never throws. */
export function cacheBudget(ms: number, now: () => number = Date.now): () => number {
  const end = now() + ms;
  return () => end - now();
}

/** `bytes` as base64, the way the sandbox's `base64 -w0` writes them. */
export function encodeCachePart(bytes: Uint8Array): string {
  let binary = "";
  // `String.fromCharCode` takes a bounded number of arguments, so build it in blocks.
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** The bytes base64 text holds, as `base64 -d` reads them. Throws on text that is not base64. */
export function decodeCachePart(text: string): Uint8Array {
  const binary = atob(text.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The time limit for one cache command: what is left, at most `CACHE_COMMAND_TIMEOUT_S`. */
function commandSeconds(remainingMs: () => number): number {
  return Math.max(1, Math.min(CACHE_COMMAND_TIMEOUT_S, Math.floor(remainingMs() / 1000)));
}

/** A command's error, short enough for a log field or a result. */
function failure(what: string, result: { stdout: string; stderr: string }): string {
  const output = truncateTail((result.stderr || result.stdout).trim(), REASON_CHARS);
  return output === "" ? `${what} failed` : `${what} failed: ${output}`;
}

/** The configured paths the workspace actually holds, one per line. */
const LIST_PATHS_SCRIPT = [
  'cd "$1" || exit 1',
  "shift",
  'for path in "$@"; do',
  '  if [ -e "$path" ]; then printf "%s\\n" "$path"; fi',
  "done",
].join("\n");

/** Splits the archive into part files, one command's worth each. */
const SPLIT_SCRIPT = [
  "set -e",
  'rm -rf "$1.parts"',
  'mkdir -p "$1.parts"',
  'split -b "$2" -d -a 4 "$1" "$1.parts/part-"',
].join("\n");

/** Appends what it reads to the archive, part by part. */
const APPEND_SCRIPT = 'base64 -d >> "$1"';

/** The part file `index` of the archive, as `SPLIT_SCRIPT` names them. */
function partPath(index: number): string {
  return `${CACHE_ARCHIVE}.parts/part-${String(index).padStart(4, "0")}`;
}

/**
 * Warms the repository's build cache: archives the configured paths the setup left, uploads the
 * archive under the environment key unless the bucket already holds it, and reports what it did.
 * It never throws: a failure is an outcome the caller logs, and the run goes on. It leaves the
 * archive out of the workspace but does not remove the configured paths: the caller does that
 * before it snapshots, whether this warm worked or not.
 */
export async function warmBuildCache(options: WarmOptions): Promise<WarmOutcome> {
  const { exec, bucket, repo, key, workspace, paths, maxBytes, remainingMs } = options;
  const partBytes = options.partBytes ?? CACHE_PART_BYTES;
  const objectKey = buildCacheObjectKey(repo, key);
  /** Whether this warm may have left a file in the sandbox's temporary directory. */
  let started = false;
  try {
    if (remainingMs() < CACHE_MIN_MS) return { status: "skipped", reason: "out of time" };
    // Once per key: a build never rewrites an archive the deployment already holds.
    const stored = await bucket.head(objectKey);
    if (stored && stored.size > 0) return { status: "stored", bytes: stored.size };
    // The paths the setup actually left: a repository may name one this commit no longer builds.
    const listed = await exec(["bash", "-c", LIST_PATHS_SCRIPT, "bash", workspace, ...paths], {
      timeoutSeconds: commandSeconds(remainingMs),
    });
    if (listed.exitCode !== 0)
      return { status: "failed", error: failure("listing the paths", listed) };
    const found = listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (found.length === 0) {
      return { status: "skipped", reason: "the setup left none of the configured paths" };
    }
    started = true;
    const archived = await exec(["tar", "-czf", CACHE_ARCHIVE, "-C", workspace, "--", ...found], {
      timeoutSeconds: commandSeconds(remainingMs),
    });
    if (archived.exitCode !== 0) return { status: "failed", error: failure("tar", archived) };
    const stat = await exec(["stat", "-c", "%s", CACHE_ARCHIVE], {
      timeoutSeconds: commandSeconds(remainingMs),
    });
    const bytes = stat.exitCode === 0 ? parseCacheBytes(stat.stdout) : null;
    if (bytes === null) return { status: "failed", error: failure("stat", stat) };
    if (!cacheFits(bytes, maxBytes)) {
      return { status: "skipped", reason: `${bytes} bytes is over the ${maxBytes}-byte cap` };
    }
    if (remainingMs() < CACHE_MIN_MS) return { status: "skipped", reason: "out of time" };
    const split = await exec(
      ["bash", "-c", SPLIT_SCRIPT, "bash", CACHE_ARCHIVE, String(partBytes)],
      { timeoutSeconds: commandSeconds(remainingMs) },
    );
    if (split.exitCode !== 0) return { status: "failed", error: failure("split", split) };
    const parts = cachePartCount(bytes, partBytes);
    // One part at a time: the Worker reads a part, hands it to R2 and reads the next, so a cache
    // larger than its memory still uploads.
    const upload = await bucket.createUpload(objectKey);
    const uploaded: { number: number; etag: string }[] = [];
    try {
      for (let index = 0; index < parts; index += 1) {
        if (remainingMs() < CACHE_MIN_MS) throw new Error("out of time");
        const read = await exec(["base64", "-w0", partPath(index)], {
          timeoutSeconds: commandSeconds(remainingMs),
          quietStdout: true,
        });
        if (read.exitCode !== 0) throw new Error(failure("reading a part", read));
        const number = index + 1;
        uploaded.push({ number, etag: await upload.part(number, decodeCachePart(read.stdout)) });
      }
      await upload.complete(uploaded);
    } catch (error) {
      await upload.abort().catch(() => undefined);
      throw error;
    }
    return { status: "uploaded", bytes, parts };
  } catch (error) {
    return { status: "failed", error: String(error) };
  } finally {
    if (started) {
      await exec(["rm", "-rf", "--", CACHE_ARCHIVE, `${CACHE_ARCHIVE}.parts`], {
        timeoutSeconds: commandSeconds(remainingMs),
      }).catch(() => undefined);
    }
  }
}

/**
 * Restores the repository's build cache into the workspace, under the environment key. It never
 * throws: a missing or failed restore is an outcome the caller logs, and the run goes on with
 * what the workspace has.
 */
export async function restoreBuildCache(options: CacheTarget): Promise<RestoreOutcome> {
  const { exec, bucket, repo, key, workspace, remainingMs } = options;
  const partBytes = options.partBytes ?? CACHE_PART_BYTES;
  const objectKey = buildCacheObjectKey(repo, key);
  /** Whether this restore may have left a file in the sandbox's temporary directory. */
  let started = false;
  try {
    const stored = await bucket.head(objectKey);
    if (!stored || stored.size <= 0) return { status: "missing" };
    if (remainingMs() < CACHE_MIN_MS) return { status: "skipped", reason: "out of time" };
    started = true;
    const cleared = await exec(["rm", "-rf", "--", CACHE_ARCHIVE], {
      timeoutSeconds: commandSeconds(remainingMs),
    });
    if (cleared.exitCode !== 0) return { status: "failed", error: failure("clearing", cleared) };
    const parts = cachePartCount(stored.size, partBytes);
    for (let index = 0; index < parts; index += 1) {
      if (remainingMs() < CACHE_MIN_MS) return { status: "skipped", reason: "out of time" };
      const part = await bucket.get(objectKey, {
        offset: index * partBytes,
        length: cachePartLength(stored.size, index, partBytes),
      });
      if (!part) return { status: "failed", error: `the object ${objectKey} went away` };
      const written = await exec(["bash", "-c", APPEND_SCRIPT, "bash", CACHE_ARCHIVE], {
        stdin: encodeCachePart(part.bytes),
        timeoutSeconds: commandSeconds(remainingMs),
        quietStdout: true,
      });
      if (written.exitCode !== 0)
        return { status: "failed", error: failure("writing a part", written) };
    }
    const extracted = await exec(["tar", "-xzf", CACHE_ARCHIVE, "-C", workspace], {
      timeoutSeconds: commandSeconds(remainingMs),
    });
    if (extracted.exitCode !== 0) return { status: "failed", error: failure("tar", extracted) };
    return { status: "restored", bytes: stored.size };
  } catch (error) {
    return { status: "failed", error: String(error) };
  } finally {
    if (started) {
      await exec(["rm", "-rf", "--", CACHE_ARCHIVE], {
        timeoutSeconds: commandSeconds(remainingMs),
      }).catch(() => undefined);
    }
  }
}
