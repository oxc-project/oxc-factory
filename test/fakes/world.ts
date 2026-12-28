/** One pretend repository and everything around it. Tests and the Worker share this isolate. */
import type { AgentName } from "../../src/core/types.ts";
import { FakeGitHub } from "./github.ts";
import { FakeSandbox } from "./sandbox.ts";

export interface World {
  github: FakeGitHub;
  sandbox: FakeSandbox;
  /** Each agent's next reports, in order. The last one repeats. */
  reports: Partial<Record<AgentName, unknown[]>>;
  /** What each agent's model was asked, as text. */
  prompts: { agent: AgentName; text: string }[];
  /** How far the clock runs ahead. */
  ahead: number;
}

const worlds = new Map<string, World>();
export function world(repo: string): World {
  let found = worlds.get(repo);
  if (!found) {
    const clock = { ahead: 0 };
    found = Object.assign(clock, {
      github: new FakeGitHub(repo, clock),
      sandbox: new FakeSandbox(),
      reports: {},
      prompts: [],
    });
    worlds.set(repo, found);
  }
  return found;
}
