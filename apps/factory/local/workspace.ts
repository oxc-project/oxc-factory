import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandboxAgent, type PrepareOptions } from "../src/sandbox-agent.ts";
import { WORKSPACE } from "../src/tools.ts";

export const featurePath = "docs/feature.md";
export const featureText = "Set `previewMode` to true.\n";

const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function git(cwd: string, args: string[], input?: string | Buffer, index?: string) {
  const result = spawnSync("git", args, {
    cwd,
    input,
    timeout: 10_000,
    env: { ...gitEnv, GIT_INDEX_FILE: index },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout;
}

export function seedRepository(root: string) {
  const source = join(root, "source");
  mkdirSync(source);
  // A small repository with a real test command. Neither the good nor bad model reply edits it.
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ scripts: { ready: "node --test ready.test.mjs" } }),
  );
  writeFileSync(
    join(source, "ready.test.mjs"),
    `
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
test('documents the previewMode setting', () => {
  const text = readFileSync('${featurePath}', 'utf8');
  assert.match(text, /\x60previewMode\x60/);
});
`,
  );
  for (const role of ["implement", "review"]) {
    const dir = join(source, ".agents/skills", role);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `${role} the approved feature.\n`);
  }
  git(source, ["init", "--quiet", "--initial-branch=main"]);
  git(source, ["add", "--all"]);
  git(source, ["commit", "--quiet", "-m", "Fixture base"]);
  const baseSha = git(source, ["rev-parse", "HEAD"]).toString().trim();
  return { source, baseSha };
}

/** Run the production workspace methods in a real checkout, without a Cloudflare Container. */
export function localAgent(source: string, baseSha: string, cwd: string) {
  const storage = new Map<string, unknown>();
  const container = {
    running: false,
    setInactivityTimeout() {},
    destroy() {
      this.running = false;
      rmSync(cwd, { recursive: true, force: true });
    },
    async exec(argv: string[], options: { cwd: string; stdin?: ReadableStream<Uint8Array> }) {
      // Only allow the fixed workspace operations exercised by the fixtures. Do not run an
      // arbitrary model-supplied shell command on the host.
      const [wrapper, flag, seconds, command, ...args] = argv;
      if (wrapper !== "timeout" || flag !== "--kill-after=5" || options.cwd !== WORKSPACE)
        throw new Error(`Unexpected container invocation: ${JSON.stringify(argv)}`);
      const timeout = Math.min(Number(seconds) * 1000, 20_000);
      if (
        command === "sh" &&
        args[0] === "-c" &&
        args[1] === 'mkdir -p "$(dirname "$1")" && cat > "$1"'
      ) {
        const target = args[3];
        if (!target?.startsWith(`${WORKSPACE}/`)) throw new Error("Not a workspace path");
        args[3] = join(cwd, target.slice(WORKSPACE.length));
      } else if (
        !(command === "git" && ["add", "diff", "merge-base"].includes(args[0] ?? "")) &&
        !(
          command === "bash" &&
          args[0] === "-c" &&
          args[1] === 'set -o pipefail; git cat-file blob "$1" | base64 -w0'
        ) &&
        !(command === "vp" && args.join(" ") === "run ready")
      ) {
        throw new Error(`Unexpected workspace command: ${JSON.stringify(argv)}`);
      }
      const input = options.stdin
        ? Buffer.from(await new Response(options.stdin).arrayBuffer())
        : undefined;
      const result = spawnSync(command!, args, {
        cwd,
        input,
        timeout,
        env: command === "vp" ? { ...gitEnv, HOME: process.env.HOME, CI: "1" } : gitEnv,
      });
      if (result.error) throw result.error;
      if (result.status === null) throw new Error(`${command} stopped: ${result.signal}`);
      return {
        output: () => ({ exitCode: result.status!, stdout: result.stdout, stderr: result.stderr }),
      };
    },
  };
  const ctx = {
    storage: {
      kv: { get: storage.get.bind(storage), put: storage.set.bind(storage) },
      get: storage.get.bind(storage),
    },
    container,
  } as unknown as DurableObjectState;
  return new (class extends SandboxAgent {
    protected readonly snapshotName = "local";
    override async prepare(_repo: string, runId: string, _token: string, options?: PrepareOptions) {
      git(source, ["clone", "--quiet", "--no-local", source, cwd]);
      const headSha = options?.pullRequest?.sha ?? baseSha;
      git(cwd, ["checkout", "--quiet", "--detach", headSha]);
      storage.set("runId", runId);
      container.running = true;
      return { headSha, baseSha };
    }
  })(ctx, {} as Env);
}
