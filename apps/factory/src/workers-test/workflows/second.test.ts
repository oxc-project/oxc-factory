/**
 * A second agent's Workflow in workerd: bump-deps' weekly run, started the way production starts
 * it (`BumpAgent.startRun()`, on the real `BUMP_WORKFLOW` binding), driven step by step over the
 * real Workflows step machinery (`waitForStepResult`, with sleeps and retry delays disabled by
 * `trackRun()`).
 *
 * It covers the parts every agent's run shares — reset-conversation, prepare, read-policy,
 * read-skill, the agent's turn (`step.prompt`), verify and cleanup — and the run's GitHub write,
 * the pull request it opens, through the fake GitHub. The fakes answer the outside world: GitHub
 * (`fakes/github.ts`), the model (`fakes/model.ts`) and the sandbox container
 * (`fakes/container.ts`). Only `request-review` is mocked: run for real, it would start a review
 * run of the pull request that outlives this test.
 */
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { bumpAgent } from "../../agents.ts";
import { BUMP_DEPS_BRANCH } from "../../branches.ts";
import { NO_POLICY } from "../../policy.ts";
import { fakeSandbox } from "../fakes/container.ts";
import { fakeGitHub } from "../fakes/github.ts";
import { fakeModel } from "../fakes/model.ts";
import { reset, setupFakes, teardownFakes, trackRun } from "../fakes/runs.ts";

const REPO = "oxc-project/oxc-factory";
const API = "https://api.github.com";
const ID = "bump-2026-01-01";
const DATE = "2026-01-01";
/** The blob `git diff` reports for the one file the agent changed, as the fake sandbox prints it. */
const BLOB = "a".repeat(40);
const CHANGED = "docs/note.md";
const CONTENT = "A note.\n";
const CONTENT_BASE64 = "QSBub3RlLgo=";
/** The policy the default branch holds: it lists the one file the agent changed for bump-deps. */
const POLICY = JSON.stringify({ auto_merge: { "bump-deps": ["docs/**"] } });

/** The report `step.prompt` gets back from the fake model's scripted turn. */
const REPORT = {
  upgraded: [{ kind: "npm", name: "vite", from: "^7.0.0", to: "^7.1.0", notes: "" }],
  skipped: [],
  codeChanges: "",
};

describe("a second agent's Workflow: bump-deps", () => {
  let head = "";

  beforeAll(setupFakes);
  afterAll(teardownFakes);
  beforeEach(async () => {
    reset();
    const github = fakeGitHub().seedRepository({ owner: "oxc-project", repo: "oxc-factory" });
    head = await github.seedCommit({
      message: "Seed the repository",
      files: {
        "AGENTS.md": "# Agents\n",
        ".agents/policy.json": POLICY,
        ".agents/skills/bump-deps/SKILL.md":
          "---\nname: bump-deps\ndescription: bump\n---\nBump.\n",
      },
    });
    github.seedBranch("main", head);
    fakeSandbox().scriptPrepare({ headSha: head });
    // The one change the agent's turn leaves in the sandbox: a new file, as `git diff --raw`
    // prints it, and its content as the factory reads it back.
    fakeSandbox().also([
      {
        command: /^git diff --cached --raw /,
        answer: { stdout: `:000000 100644 ${"0".repeat(40)} ${BLOB} A\0${CHANGED}\0` },
      },
      { command: /^bash -c .*git cat-file blob/, answer: { stdout: `${CONTENT_BASE64}\n` } },
    ]);
    fakeModel().answer({ toolCalls: [{ name: "think_final_answer", args: REPORT }] });
  });

  it("runs prepare, the agent's turn, verify and the pull request, and writes to GitHub", async () => {
    // The introspection opens before the Agent starts the run, as production's cron does.
    const run = await trackRun("BUMP_WORKFLOW", ID, async (m) => {
      await m.mockStepResult({ name: "request-review" }, "mocked");
    });
    const agent = await bumpAgent(env, REPO);
    expect(await agent.startRun(DATE, ID)).toBe(ID);

    expect(await run.step("reset-conversation")).toBeUndefined();
    expect(await run.step("prepare")).toEqual({ headSha: head, baseSha: head });
    // The policy lists the changed path under auto_merge["bump-deps"], which an earlier version
    // turned GitHub auto-merge on for.
    expect(await run.step("read-policy")).toEqual({
      ...NO_POLICY,
      auto_merge: { ...NO_POLICY.auto_merge, "bump-deps": ["docs/**"] },
    });
    // The skill is read in the sandbox, where the fake answers `cat` with nothing.
    expect(await run.step("read-skill")).toBe("");
    // The agent's turn: a real `step.prompt`, answered by the fake model.
    expect(await run.step("upgrade:submit")).toEqual({ submissionId: expect.any(String) });
    // Verify is the factory's own check, run in the fake sandbox.
    expect(await run.step("verify")).toMatchObject({ ok: true, exitCode: 0 });
    expect(fakeSandbox().ran("vp run ready")).toHaveLength(1);

    const pull = (await run.step("pull-request")) as { status: string; html_url: string };
    expect(pull.status).toBe("pr-opened");
    // Review decides the merge; the run hands the pull request over and turns no auto-merge on.
    expect(await run.step("request-review")).toBe("mocked");
    await run.step("cleanup");

    await run.waitForStatus("complete");
    expect(await run.output()).toEqual({ status: "pr-opened", url: pull.html_url });

    // The turn read the repository's skill and returned the scripted report.
    expect(fakeModel().requests).toHaveLength(1);
    expect(fakeModel().requests[0]?.lastUserText).toContain(".agents/skills/bump-deps/SKILL.md");

    // The run's GitHub write: a commit on bump-deps' branch, and the pull request from it.
    expect(fakeGitHub().branchTip(BUMP_DEPS_BRANCH)).not.toBeNull();
    expect(fakeGitHub().fileOn(BUMP_DEPS_BRANCH, CHANGED)).toBe(CONTENT);
    const number = Number(/\/pull\/(\d+)$/.exec(pull.html_url)?.[1]);
    expect(fakeGitHub().pullRequest(number)).toMatchObject({
      title: "chore(deps): upgrade 1 dependency",
      head: { ref: BUMP_DEPS_BRANCH },
      base: { ref: "main" },
    });
    // GitHub auto-merge stays off even though the policy lists every changed path: review
    // decides the merge, and the run never turns auto-merge on.
    expect(fakeGitHub().pullRequest(number)?.autoMerge).toBe(false);
    expect(fakeGitHub().requests).toContainEqual({
      method: "POST",
      url: `${API}/repos/${REPO}/pulls`,
    });
    // Cleanup destroyed the sandbox prepare started.
    expect(fakeSandbox().destroys).toBe(1);

    await run.dispose();
  }, 60_000);
});
