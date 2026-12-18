# Repository models

A repository can choose the Workers AI models its runs use, agent by agent. Commit `.agents/models.json`:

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

- Each key is an agent's name: `build`, `bump-deps`, `captain`, `plan`, `rebase`, `review` or `triage`. These are the `snapshotName`s of the agent classes, because the bump-deps class has no `agentName`. The factory refuses any other key.
- `primary` is the model a call tries first. `fallback` is the model the call goes to when `primary` fails before it produces any output. Both are Workers AI model ids, `@cf/…`. Both are required, and the factory refuses other fields.
- An agent that the file does not name keeps the factory's choice. So does a repository without the file.
- The file is at most 4 KB.

The factory chooses each run's models per agent. It tries these in order (the factory's side is the `FACTORY_MODELS` Worker binding, in the README's Configuration section):

1. the repository's `.agents/models.json`, when it names the agent and the factory allows its pair;
2. the factory's `FACTORY_MODELS` entry for the agent;
3. the `default` pair of `FACTORY_MODELS`;
4. the code default: `BUILD_MODELS` for the build agent, and `DEFAULT_MODELS` for every other agent (`src/model.ts`).

The **allowlist** is the `allow` list of `FACTORY_MODELS`: the model ids a repository may pick. Without an `allow` list, every model that `FACTORY_MODELS` names is allowed. The allowlist checks the repository's file only, never the factory's own entries. If a pair is not on the allowlist, the factory refuses it in the same way as an invalid file: the run uses the factory's choice, and the factory logs `models-invalid` with the models that were not allowed. When `FACTORY_MODELS` is absent or invalid, the code defaults apply. The allowlist is then the models that the code defaults name (so a repository can still choose between those), and the factory logs the configuration itself as `models-invalid`.

An invalid file never fails the run. A file is invalid when it is not JSON, is over 4 KB, has an agent name that no class declares, has a missing or extra field, or has an empty model id. The run then uses the factory's choice and logs `models-invalid` with the path and the reason, so a mistake never passes silently. If the factory cannot read the file at all, it logs `models-read-failed`, and the run goes on as if there were no file. The prepare step logs `models-read` (the path, the commit, and whether it found and parsed a file). Each run logs `models-chosen` once, with the agent, its primary and fallback, and where they came from: `repository`, `factory-agent`, `factory-default` or `code`.

The factory reads the file through the GitHub API at the default branch's head. It never reads it from the sandbox or a pull request, so a pull request cannot choose the model that reviews it. To change the file, you need a commit to the default branch. The allowlist limits what a repository may pick, so keep it narrow if the default branch is not trusted.
