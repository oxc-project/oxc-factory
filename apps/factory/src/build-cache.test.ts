import { describe, expect, it } from "vite-plus/test";
import {
  CACHE_PART_BYTES,
  buildCacheObjectKey,
  cacheFits,
  cachePartCount,
  cachePartLength,
  decodeCachePart,
  encodeCachePart,
  parseCacheBytes,
  restoreBuildCache,
  warmBuildCache,
  type CacheBucket,
  type CacheExec,
  type CacheUpload,
} from "./build-cache.ts";

const WORKSPACE = "/workspace";
const REPO = "oxc-project/oxc";
const KEY = "env-key";

const OK = { exitCode: 0, stdout: "", stderr: "" };

/** A fake sandbox: a file tree, and the commands the cache runs on it. */
class FakeSandbox {
  /** Every file the sandbox holds, by absolute path. */
  readonly files = new Map<string, Uint8Array>();
  /** The commands it ran, in order, as their argv joined by spaces. */
  readonly commands: string[] = [];
  /** A command whose line holds this text fails with exit code 1. */
  failOn: string | undefined;

  exec: CacheExec = async (argv, options) => {
    const line = argv.join(" ");
    this.commands.push(line);
    if (this.failOn !== undefined && line.includes(this.failOn)) {
      return { exitCode: 1, stdout: "", stderr: `${argv[0]} refused` };
    }
    switch (argv[0]) {
      case "bash":
        return this.#bash(argv, options.stdin);
      case "tar":
        return this.#tar(argv);
      case "stat": {
        const bytes = this.files.get(argv[3] ?? "");
        if (!bytes) return { exitCode: 1, stdout: "", stderr: "no such file" };
        return { exitCode: 0, stdout: `${bytes.length}\n`, stderr: "" };
      }
      case "base64": {
        const bytes = this.files.get(argv[2] ?? "");
        if (!bytes) return { exitCode: 1, stdout: "", stderr: "no such file" };
        return { exitCode: 0, stdout: encodeCachePart(bytes), stderr: "" };
      }
      case "rm": {
        for (const path of argv.slice(3)) this.#remove(path);
        return OK;
      }
      default:
        throw new Error(`the fake sandbox does not run ${line}`);
    }
  };

  /** Whether the tree holds `path`, as a file or as a directory of files. */
  #exists(path: string): boolean {
    for (const name of this.files.keys()) {
      if (name === path || name.startsWith(`${path}/`)) return true;
    }
    return false;
  }

  #remove(path: string): void {
    for (const name of [...this.files.keys()]) {
      if (name === path || name.startsWith(`${path}/`)) this.files.delete(name);
    }
  }

  /** The scripts the cache runs through `bash -c`, as `build-cache.ts` writes them. */
  #bash(argv: string[], stdin: string | undefined) {
    const script = argv[2] ?? "";
    if (script.startsWith('cd "$1"')) {
      const workspace = argv[4] ?? "";
      const present = argv
        .slice(5)
        .filter((path) => this.#exists(`${workspace}/${path.replace(/\/$/, "")}`));
      return { exitCode: 0, stdout: present.map((path) => `${path}\n`).join(""), stderr: "" };
    }
    if (script.startsWith("set -e")) {
      // `split`: the archive into part files, as many as its size needs.
      const archive = argv[4] ?? "";
      const partBytes = Number(argv[5] ?? "0");
      const bytes = this.files.get(archive) ?? new Uint8Array();
      for (let index = 0; index < cachePartCount(bytes.length, partBytes); index += 1) {
        const start = index * partBytes;
        this.files.set(
          `${archive}.parts/part-${String(index).padStart(4, "0")}`,
          bytes.slice(start, start + partBytes),
        );
      }
      return OK;
    }
    if (script.startsWith("base64 -d")) {
      // A restore appends each part it reads on stdin to the archive.
      const archive = argv[4] ?? "";
      const before = this.files.get(archive) ?? new Uint8Array();
      const part = decodeCachePart(stdin ?? "");
      const merged = new Uint8Array(before.length + part.length);
      merged.set(before);
      merged.set(part, before.length);
      this.files.set(archive, merged);
      return OK;
    }
    throw new Error(`the fake sandbox does not run bash -c ${script}`);
  }

  /** The archive is JSON here: gzip is the real sandbox's, and a test checks the bytes. */
  #tar(argv: string[]) {
    const archive = argv[2] ?? "";
    if (argv[1] === "-czf") {
      const workspace = argv[4] ?? "";
      const entries: [string, string][] = [];
      for (const path of argv.slice(6)) {
        const root = `${workspace}/${path.replace(/\/$/, "")}`;
        for (const [name, bytes] of this.files) {
          if (name === root || name.startsWith(`${root}/`)) {
            entries.push([name.slice(workspace.length + 1), encodeCachePart(bytes)]);
          }
        }
      }
      this.files.set(archive, new TextEncoder().encode(JSON.stringify(entries)));
      return OK;
    }
    if (argv[1] === "-xzf") {
      const workspace = argv[4] ?? "";
      const text = new TextDecoder().decode(this.files.get(archive) ?? new Uint8Array());
      for (const [path, base64] of JSON.parse(text) as [string, string][]) {
        this.files.set(`${workspace}/${path}`, decodeCachePart(base64));
      }
      return OK;
    }
    throw new Error(`the fake sandbox does not run tar ${argv.slice(1).join(" ")}`);
  }
}

/** A fake R2 bucket: one object per key, read back in ranges. */
class FakeBucket implements CacheBucket {
  readonly objects = new Map<string, Uint8Array>();
  /** How many times the cache stored an object. */
  puts = 0;

  async head(key: string): Promise<{ size: number } | null> {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.length } : null;
  }

  async get(
    key: string,
    range: { offset: number; length: number },
  ): Promise<{ bytes: Uint8Array } | null> {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { bytes: bytes.slice(range.offset, range.offset + range.length) };
  }

  async createUpload(key: string): Promise<CacheUpload> {
    const stored = new Map<number, Uint8Array>();
    return {
      part: async (number, bytes) => {
        stored.set(number, bytes);
        return `etag-${number}`;
      },
      complete: async (uploaded) => {
        this.puts += 1;
        const parts = uploaded.map(({ number }) => stored.get(number) ?? new Uint8Array());
        const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.length;
        }
        this.objects.set(key, bytes);
      },
      abort: async () => {
        stored.clear();
      },
    };
  }
}

/** A sandbox holding `files`, a bucket, and what a warm or a restore gets. */
function setup(files: Record<string, number> = {}) {
  const sandbox = new FakeSandbox();
  for (const [path, length] of Object.entries(files)) {
    sandbox.files.set(`${WORKSPACE}/${path}`, new Uint8Array(length).fill(path.length));
  }
  const bucket = new FakeBucket();
  const target = {
    exec: sandbox.exec,
    bucket,
    repo: REPO,
    key: KEY,
    workspace: WORKSPACE,
    remainingMs: () => 60_000,
    partBytes: 2048,
  };
  return { sandbox, bucket, target };
}

describe("buildCacheObjectKey", () => {
  it("keys one object per repository and environment key", () => {
    expect(buildCacheObjectKey(REPO, KEY)).toBe(`build-cache/${REPO}/${KEY}.tar.gz`);
    expect(buildCacheObjectKey("oxc-project/oxc-factory", KEY)).not.toBe(
      buildCacheObjectKey(REPO, KEY),
    );
    expect(buildCacheObjectKey(REPO, "other")).not.toBe(buildCacheObjectKey(REPO, KEY));
  });
});

describe("cacheFits", () => {
  it("keeps a positive archive of at most the deployment's cap", () => {
    expect(cacheFits(1, 10)).toBe(true);
    expect(cacheFits(10, 10)).toBe(true);
    expect(cacheFits(11, 10)).toBe(false);
    expect(cacheFits(0, 10)).toBe(false);
    expect(cacheFits(-1, 10)).toBe(false);
    expect(cacheFits(Number.NaN, 10)).toBe(false);
  });
});

describe("cachePartCount and cachePartLength", () => {
  it("covers the archive in parts of at most the part size", () => {
    expect(cachePartCount(0, 10)).toBe(0);
    expect(cachePartCount(10, 10)).toBe(1);
    expect(cachePartCount(11, 10)).toBe(2);
    expect(cachePartCount(25, 10)).toBe(3);
    expect(cachePartLength(25, 0, 10)).toBe(10);
    expect(cachePartLength(25, 2, 10)).toBe(5);
    expect(cachePartLength(25, 3, 10)).toBe(0);
  });

  it("moves 8 MiB at a time unless a test asks for less", () => {
    expect(CACHE_PART_BYTES).toBe(8 * 1024 * 1024);
    expect(cachePartCount(CACHE_PART_BYTES * 2 + 1)).toBe(3);
  });
});

describe("parseCacheBytes", () => {
  it("reads the size stat printed, and nothing else", () => {
    expect(parseCacheBytes("2048\n")).toBe(2048);
    expect(parseCacheBytes(" 0 ")).toBe(0);
    expect(parseCacheBytes("")).toBeNull();
    expect(parseCacheBytes("12a")).toBeNull();
  });
});

describe("base64 parts", () => {
  it("round-trips bytes, including a part over one fromCharCode block", () => {
    const small = new Uint8Array([0, 1, 2, 10, 13, 254, 255]);
    expect([...decodeCachePart(encodeCachePart(small))]).toEqual([...small]);
    const large = new Uint8Array(70_000).map((_, index) => index % 256);
    expect([...decodeCachePart(encodeCachePart(large))]).toEqual([...large]);
  });
});

describe("warmBuildCache and restoreBuildCache", () => {
  const files = { "target/debug/app": 5000, "target/debug/deps/lib.rlib": 3000 };

  it("uploads the configured paths once per key, and a later start restores them", async () => {
    const { sandbox, bucket, target } = setup(files);
    const warm = await warmBuildCache({
      ...target,
      paths: ["target/", ".cargo"],
      maxBytes: 1 << 20,
    });
    expect(warm.status).toBe("uploaded");
    const objectKey = buildCacheObjectKey(REPO, KEY);
    const stored = bucket.objects.get(objectKey) ?? new Uint8Array();
    expect(stored.length).toBeGreaterThan(0);

    // The same key is warmed once: a second build writes nothing.
    const again = await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    expect(again).toEqual({ status: "stored", bytes: stored.length });
    expect(bucket.puts).toBe(1);

    // A later sandbox start has the workspace without them, and gets them back.
    sandbox.files.clear();
    const restore = await restoreBuildCache(target);
    expect(restore).toEqual({ status: "restored", bytes: stored.length });
    expect([...(sandbox.files.get(`${WORKSPACE}/target/debug/app`) ?? [])]).toEqual([
      ...new Uint8Array(5000).fill("target/debug/app".length),
    ]);
    expect([...(sandbox.files.get(`${WORKSPACE}/target/debug/deps/lib.rlib`) ?? [])]).toEqual([
      ...new Uint8Array(3000).fill("target/debug/deps/lib.rlib".length),
    ]);
  });

  it("skips an archive over the deployment's cap, and stores nothing", async () => {
    const { bucket, target } = setup(files);
    const warm = await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 100 });
    expect(warm.status).toBe("skipped");
    expect(warm).toMatchObject({ reason: expect.stringContaining("over the 100-byte cap") });
    expect(bucket.puts).toBe(0);
    expect(bucket.objects.size).toBe(0);
  });

  it("skips when the setup left none of the configured paths", async () => {
    const { bucket, target } = setup({});
    const warm = await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    expect(warm).toEqual({
      status: "skipped",
      reason: "the setup left none of the configured paths",
    });
    expect(bucket.puts).toBe(0);
  });

  it("stops when the build has no time left", async () => {
    const { sandbox, bucket, target } = setup(files);
    const warm = await warmBuildCache({
      ...target,
      paths: ["target/"],
      maxBytes: 1 << 20,
      remainingMs: () => 1000,
    });
    expect(warm).toEqual({ status: "skipped", reason: "out of time" });
    expect(sandbox.commands).toEqual([]);
    expect(bucket.puts).toBe(0);
  });

  it("reports a failed archive without throwing", async () => {
    const { sandbox, target } = setup(files);
    sandbox.failOn = "tar -czf";
    const warm = await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    expect(warm.status).toBe("failed");
    expect(warm).toMatchObject({ error: expect.stringContaining("tar failed") });
  });

  it("stores no object when a part cannot be read, and continues", async () => {
    const { sandbox, bucket, target } = setup(files);
    sandbox.failOn = "base64 -w0";
    const warm = await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    expect(warm.status).toBe("failed");
    expect(warm).toMatchObject({ error: expect.stringContaining("reading a part failed") });
    expect(bucket.puts).toBe(0);
    expect(bucket.objects.size).toBe(0);
  });

  it("reports a missing object, and continues", async () => {
    const { sandbox, target } = setup(files);
    expect(await restoreBuildCache(target)).toEqual({ status: "missing" });
    expect(sandbox.commands).toEqual([]);
  });

  it("reports a failed restore without throwing", async () => {
    const { sandbox, bucket, target } = setup(files);
    await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    expect(bucket.objects.size).toBe(1);
    sandbox.files.clear();
    sandbox.failOn = "base64 -d";
    const restore = await restoreBuildCache(target);
    expect(restore.status).toBe("failed");
    expect(restore).toMatchObject({ error: expect.stringContaining("writing a part failed") });
  });

  it("archives inside the sandbox's temporary files, never the workspace", async () => {
    const { sandbox, target } = setup(files);
    await warmBuildCache({ ...target, paths: ["target/"], maxBytes: 1 << 20 });
    const archive = sandbox.commands.find((line) => line.startsWith("tar -czf "));
    expect(archive).toContain(
      "tar -czf /tmp/oxc-factory-build-cache.tar.gz -C /workspace -- target/",
    );
    // The archive and its parts are cleaned up afterwards.
    expect(sandbox.commands.at(-1)).toContain("rm -rf -- /tmp/oxc-factory-build-cache.tar.gz");
  });
});
