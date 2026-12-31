/** One run's Linux container: starting it from a snapshot, running commands, and reading changes. */
import type { FileChange } from "./github.ts";
import { HOSTS } from "./network.ts";

export const WORKSPACE = "/workspace";
const IMAGE = "cloudflare/debian-trixie";
/**
 * The certificate authority that signs what `egress.ts` answers. Cloudflare writes a new one when a
 * container starts, so tools read this file: a copy would go stale in a snapshot. It is all they
 * need to trust, since every HTTPS request they can make goes through `egress.ts`.
 */
const CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const IDLE_MS = 30 * 60_000;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 8_000_000;

const ENV: Record<string, string> = {
  HOME: "/root",
  VP_HOME: "/opt/vite-plus",
  PATH: "/opt/vite-plus/bin:/root/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  CI: "1",
  NODE_EXTRA_CA_CERTS: CA,
  SSL_CERT_FILE: CA,
  GIT_SSL_CAINFO: CA,
  CURL_CA_BUNDLE: CA,
  CARGO_HTTP_CAINFO: CA,
  CARGO_NET_GIT_FETCH_WITH_CLI: "true",
  GIT_TERMINAL_PROMPT: "0",
};

/** Node.js 26 needs libatomic1, which the image lacks. */
const BOOTSTRAP = [
  "set -e",
  "apt-get update -qq",
  "apt-get install -qq -y --no-install-recommends ca-certificates curl git jq libatomic1 xz-utils unzip build-essential pkg-config",
  "git config --global user.name oxc-factory",
  "git config --global user.email oxc-factory@users.noreply.github.com",
  "git config --global advice.detachedHead false",
].join("\n");

export interface Result {
  code: number;
  out: string;
}

export class CommandFailed extends Error {}

export type Instance = "standard-1" | "standard-2" | "standard-3" | "standard-4";

export class Sandbox {
  constructor(
    readonly container: Container,
    readonly egress: Fetcher,
  ) {}

  async start(instance: Instance, snapshot: string | null): Promise<void> {
    const container = this.container;
    // A retried step starts over: what an earlier try left in the workspace is unknown.
    if (container.running) await container.destroy();
    for (const host of HOSTS) {
      await container.interceptOutboundHttp(host, this.egress);
      await container.interceptOutboundHttps(host, this.egress);
    }
    container.start({
      ...(snapshot === null ? { image: IMAGE } : { containerSnapshot: { id: snapshot } }),
      entrypoint: ["sleep", "infinity"],
      enableInternet: false,
      instance,
    });
    await container.setInactivityTimeout(IDLE_MS);
  }

  /** Runs a command. `out` is stdout and stderr together, in the order they were printed. */
  async exec(
    argv: string[],
    options: { seconds?: number; cwd?: string; stdin?: string } = {},
  ): Promise<Result> {
    if (!this.container.running) throw new Error("The sandbox stopped, and its files are gone.");
    const child = await this.container.exec(
      ["timeout", "--kill-after=5", String(options.seconds ?? 600), ...argv],
      {
        cwd: options.cwd ?? WORKSPACE,
        env: ENV,
        stderr: "combined",
        ...(options.stdin === undefined ? {} : { stdin: new Blob([options.stdin]).stream() }),
      },
    );
    const output = await child.output();
    return { code: output.exitCode, out: new TextDecoder().decode(output.stdout) };
  }

  bash(script: string, options: { seconds?: number; cwd?: string } = {}): Promise<Result> {
    return this.exec(["bash", "-o", "pipefail", "-c", script], options);
  }

  async must(argv: string[], options: { seconds?: number; cwd?: string } = {}): Promise<string> {
    const { code, out } = await this.exec(argv, options);
    if (code !== 0)
      throw new CommandFailed(
        `${argv.join(" ").slice(0, 200)} exited ${code}: ${out.slice(-1500)}`,
      );
    return out;
  }

  /** A fresh image with the repository at `sha`, set up. What a snapshot is taken of. */
  async build(repo: string, sha: string, setup: string): Promise<void> {
    await this.must(["bash", "-c", BOOTSTRAP], { cwd: "/" });
    await this.must(
      [
        "git",
        "clone",
        "--quiet",
        "--filter=blob:none",
        `https://github.com/${repo}.git`,
        WORKSPACE,
      ],
      { cwd: "/", seconds: 900 },
    );
    await this.must(["git", "checkout", "--quiet", "--detach", sha]);
    if (setup) await this.must(["bash", "-o", "pipefail", "-ec", setup], { seconds: 2400 });
  }

  /**
   * Moves a restored checkout to `sha`, and leaves nothing else behind. `pull` fetches a pull
   * request's head, which a fork's commit is only reachable through.
   */
  async checkout(sha: string, base: string, pull: number | null, refresh: string): Promise<void> {
    const refs = [`+${base}:refs/factory/base`];
    if (pull !== null) refs.push(`+refs/pull/${pull}/head:refs/factory/pull`);
    else if (sha !== base) refs.push(sha);
    await this.must(["git", "fetch", "--quiet", "--no-tags", "origin", ...refs], { seconds: 900 });
    // GitHub can move a pull request's ref a little after its head.
    const { code } = await this.exec(["git", "cat-file", "-e", `${sha}^{commit}`]);
    if (code !== 0) {
      await this.must(["git", "fetch", "--quiet", "--no-tags", "origin", sha], { seconds: 900 });
    }
    await this.must(["git", "checkout", "--quiet", "--force", "--detach", sha]);
    await this.must(["git", "clean", "-fdq"]);
    if (refresh) await this.must(["bash", "-o", "pipefail", "-ec", refresh], { seconds: 1200 });
  }

  /** The text of a file at the base commit, which nobody but the maintainers wrote. */
  async baseFile(path: string): Promise<string> {
    const { code, out } = await this.exec(["git", "show", `refs/factory/base:${path}`]);
    return code === 0 ? out : "";
  }

  /**
   * Every file that differs between two trees, ready to commit through the API. It reads recorded
   * trees, never the working directory, so nothing written after a check can slip in.
   */
  async changes(from: string, to: string): Promise<FileChange[]> {
    const raw = await this.must([
      "git",
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      from,
      to,
    ]);
    const entries = parseRaw(raw);
    if (entries.length > MAX_FILES)
      throw new CommandFailed(
        `The change touches ${entries.length} files; the most is ${MAX_FILES}.`,
      );
    return Promise.all(
      entries.map(async ({ path, mode, blob }) => {
        if (blob === null) return { path, mode, content: null };
        const content = await this.must([
          "bash",
          "-c",
          'git cat-file blob "$1" | base64 -w0',
          "-",
          blob,
        ]);
        if (content.length > MAX_FILE_BYTES)
          throw new CommandFailed(`${path} is too large to commit.`);
        return { path, mode, content };
      }),
    );
  }

  /** The paths that differ between two trees. */
  async names(from: string, to: string): Promise<string[]> {
    const text = await this.must(["git", "diff", "--name-only", "-z", "--no-renames", from, to]);
    return text.split("\0").filter(Boolean);
  }

  /** How many lines differ between two trees. */
  async lines(from: string, to: string): Promise<number> {
    const text = await this.must(["git", "diff", "--numstat", from, to]);
    return text.split("\n").reduce((sum, row) => {
      const [added, removed] = row.split("\t").map(Number);
      return sum + (added || 0) + (removed || 0);
    }, 0);
  }

  /** Records everything in the working directory as a tree. */
  async record(): Promise<string> {
    await this.must(["git", "add", "--all"]);
    return (await this.must(["git", "write-tree"])).trim();
  }

  /** Makes the working directory exactly a recorded tree or commit. */
  async restore(tree: string): Promise<void> {
    await this.must(["git", "read-tree", "--reset", "-u", tree]);
    await this.must(["git", "clean", "-fdq"]);
  }

  async snapshot(name: string): Promise<string> {
    return (await this.container.snapshotContainer({ name })).id;
  }

  async stop(): Promise<void> {
    if (this.container.running) await this.container.destroy();
  }
}

/** Parses `git diff --raw -z --no-renames --no-abbrev`. Throws on anything it does not expect. */
export function parseRaw(
  raw: string,
): { path: string; mode: FileChange["mode"]; blob: string | null }[] {
  const fields = raw.split("\0").filter((field) => field !== "");
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    const header = /^:(\d{6}) (\d{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) ([ADMT])$/.exec(fields[i]!);
    const path = fields[i + 1];
    if (!header || path === undefined) throw new Error(`Unexpected git diff output: ${fields[i]}`);
    const deleted = header[4] === "D";
    const mode = deleted ? header[1]! : header[2]!;
    if (mode !== "100644" && mode !== "100755" && mode !== "120000") {
      throw new CommandFailed(`${path} has file mode ${mode}, which the factory does not commit.`);
    }
    entries.push({ path, mode: mode as FileChange["mode"], blob: deleted ? null : header[3]! });
  }
  return entries;
}

/** A path the model gave, as an absolute one inside the workspace. */
export function inside(input: string): string {
  const parts: string[] = [];
  for (const part of (input.startsWith("/") ? input : `${WORKSPACE}/${input}`).split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  const path = `/${parts.join("/")}`;
  if (!path.startsWith(`${WORKSPACE}/`)) throw new Error(`${input} is outside ${WORKSPACE}`);
  return path;
}

/** Keeps the end of long output, where errors usually are. */
export function tail(text: string, max = 10_000): string {
  return text.length <= max
    ? text
    : `[… ${text.length - max} earlier characters cut …]\n${text.slice(-max)}`;
}
