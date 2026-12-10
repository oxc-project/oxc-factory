# Repository models

A repository can choose the Workers AI models its runs run on, agent by agent. Commit `.agents/models.json`:

```json
{
  "plan": {
    "primary": "@cf/zai-org/glm-5.3",
    "fallback": "@cf/deepseek-ai/deepseek-v4.1-flash-1017"
  },
  "build": {
    "primary": "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    "fallback": "@cf/zai-org/glm-5.3"
  }
}
```

- Each key is an agent's name: `build`, `bump-deps`, `plan`, `rebase`, `review` or `triage`. These are the agent classes' `snapshotName`s, since bump-deps' class has no `agentName`. Any other key is refused.
- `primary` is the model a call tries first, and `fallback` the model it goes to when `primary` fails before it produces any output. Both are Workers AI model ids, `@cf/…`. Both are required, and other fields are refused.
- An agent the file does not name keeps the factory's choice, as does a repository without the file.
- The file is at most 4 KB.

The factory chooses each run's models per agent, from these in turn (the factory's side is the `FACTORY_MODELS` Worker binding, in README's Configuration section):

1. the repository's `.agents/models.json`, when it names the agent and the factory allows its pair;
2. the factory's `FACTORY_MODELS` entry for the agent;
3. `FACTORY_MODELS`'s `default` pair;
4. the code default: `BUILD_MODELS` for the build agent, `DEFAULT_MODELS` for every other (`src/model.ts`).

The **allowlist** is `FACTORY_MODELS`'s `allow` list: the model ids a repository may pick. Without an `allow` list, every model `FACTORY_MODELS` names is allowed. It gates the repository's file only, never the factory's own entries. A pair the allowlist does not name is refused exactly as an invalid file is: the run uses the factory's choice, and the refusal is logged as `models-invalid` with the models that were not allowed. When `FACTORY_MODELS` is absent or invalid, the code defaults apply, the allowlist is the models they name (so a repository can still choose between those), and the configuration itself is logged as `models-invalid`.

An invalid file — not JSON, over 4 KB, an agent name no class declares, a missing or extra field, an empty model id — never fails the run: the run uses the factory's choice and logs `models-invalid` with the path and the reason, so a mistake never passes silently. A file that cannot be read at all is logged as `models-read-failed`, and the run goes on as without it. The prepare step logs `models-read` (the path, the commit, and whether a file was found and parsed), and each run logs `models-chosen` once with the agent, its primary and fallback, and where they came from: `repository`, `factory-agent`, `factory-default` or `code`.

The factory reads the file through the GitHub API at the default branch's head, never from the sandbox or a pull request, so a pull request cannot choose the model that reviews it; changing it takes a commit to the default branch. The allowlist is what bounds what a repository may pick, so keep it narrow for a default branch that is not trusted.
