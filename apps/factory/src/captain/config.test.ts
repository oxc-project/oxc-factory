import { describe, expect, it } from "vite-plus/test";
import type { Octokit } from "../github.ts";
import {
  CAPTAIN_CONFIG_PATH,
  MAX_CAPTAIN_CONFIG_BYTES,
  MAX_CAPTAIN_REPOSITORIES,
  allowlistRepo,
  appInstalled,
  parseCaptainConfig,
  readCaptainConfig,
  repositoryPublic,
} from "./config.ts";

const REF = { owner: "oxc-project", repo: "oxc-factory" };
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** What the contents API answers for the allowlist: the file's text, or why it has none. */
type Allowlist = { text: string } | "missing" | "error";

/** A GitHub that lists the factory's default branch, and reads the allowlist as `found`. */
function github(found: Allowlist) {
  const asked: string[] = [];
  const fake = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: "main" } }),
        getBranch: async ({ branch }: { branch: string }) => {
          asked.push(`branch ${branch}`);
          return { data: { commit: { sha: SHA } } };
        },
        getContent: async ({ path, ref }: { path: string; ref: string }) => {
          asked.push(`${path}@${ref}`);
          if (found === "missing") throw Object.assign(new Error("Not Found"), { status: 404 });
          if (found === "error") throw Object.assign(new Error("Server Error"), { status: 500 });
          return {
            data: { type: "file", encoding: "base64", content: btoa(found.text) },
          };
        },
      },
    },
  };
  return { github: fake as unknown as Octokit, asked };
}

/** An Octokit that answers one endpoint, or throws the status `status`. */
function endpoint(answer: () => unknown, status?: number) {
  return {
    rest: {
      apps: {
        getRepoInstallation: async () => {
          if (status !== undefined) throw Object.assign(new Error("no"), { status });
          return answer();
        },
      },
      repos: {
        get: async () => {
          if (status !== undefined) throw Object.assign(new Error("no"), { status });
          return answer();
        },
      },
    },
  } as unknown as Octokit;
}

describe("parseCaptainConfig", () => {
  it("reads the repositories the file lists", () => {
    expect(
      parseCaptainConfig('{"repositories": ["oxc-project/oxc", "oxc-project/oxc-website"]}'),
    ).toEqual({
      ok: true,
      repositories: ["oxc-project/oxc", "oxc-project/oxc-website"],
    });
  });

  it("reads a missing list as an empty one, and each repository once", () => {
    expect(parseCaptainConfig("{}")).toEqual({ ok: true, repositories: [] });
    expect(parseCaptainConfig('{"repositories": ["oxc-project/oxc", "Oxc-Project/OXC"]}')).toEqual({
      ok: true,
      repositories: ["oxc-project/oxc"],
    });
  });

  it("refuses a file that is not JSON, or names an unknown field", () => {
    const notJson = parseCaptainConfig("repositories: oxc-project/oxc");
    expect(notJson.ok).toBe(false);
    const unknown = parseCaptainConfig('{"repositories": [], "repos": []}');
    expect(unknown.ok).toBe(false);
    expect(unknown.ok || unknown.error).toContain("repos");
  });

  it("caps the count, each name's shape and the file's size", () => {
    const many = Array.from(
      { length: MAX_CAPTAIN_REPOSITORIES + 1 },
      (_, index) => `oxc-project/repo-${index}`,
    );
    const tooMany = parseCaptainConfig(JSON.stringify({ repositories: many }));
    expect(tooMany.ok).toBe(false);
    for (const name of ["oxc-project", "oxc-project/", "/oxc", "oxc project/oxc", "a/b/c"]) {
      expect(parseCaptainConfig(JSON.stringify({ repositories: [name] })).ok).toBe(false);
    }
    const long = "x".repeat(MAX_CAPTAIN_CONFIG_BYTES);
    const tooBig = parseCaptainConfig(`${long}{"repositories": []}`);
    expect(tooBig.ok).toBe(false);
    expect(tooBig.ok || tooBig.error).toContain(String(MAX_CAPTAIN_CONFIG_BYTES));
  });
});

describe("allowlistRepo", () => {
  it("names the factory's own repository from the FACTORY_REPO binding", () => {
    const env = { FACTORY_REPO: " oxc-project/oxc-factory " } as unknown as Env;
    expect(allowlistRepo(env)).toEqual(REF);
  });
});

describe("readCaptainConfig", () => {
  it("reads the allowlist at the factory's default head", async () => {
    const { github: fake, asked } = github({ text: '{"repositories": ["oxc-project/oxc"]}' });
    expect(await readCaptainConfig(fake, REF)).toEqual({
      ok: true,
      repositories: ["oxc-project/oxc"],
    });
    expect(asked).toEqual(["branch main", `${CAPTAIN_CONFIG_PATH}@${SHA}`]);
  });

  it("reads a missing file as an empty list", async () => {
    expect(await readCaptainConfig(github("missing").github, REF)).toEqual({
      ok: true,
      repositories: [],
    });
  });

  it("reads a file that does not parse as allowing nothing", async () => {
    const parsed = await readCaptainConfig(
      github({ text: '{"repositories": "oxc-project/oxc"}' }).github,
      REF,
    );
    expect(parsed.ok).toBe(false);
  });

  it("throws when the file cannot be read, so a failed read never widens the list", async () => {
    await expect(readCaptainConfig(github("error").github, REF)).rejects.toThrow("Server Error");
  });
});

describe("appInstalled", () => {
  it("is true when GitHub names the repository's installation", async () => {
    expect(
      await appInstalled(
        endpoint(() => ({ data: { id: 7 } })),
        "oxc-project/oxc",
      ),
    ).toBe(true);
  });

  it("is false when the App is not installed, and throws on any other failure", async () => {
    expect(
      await appInstalled(
        endpoint(() => ({}), 404),
        "oxc-project/oxc",
      ),
    ).toBe(false);
    await expect(
      appInstalled(
        endpoint(() => ({}), 500),
        "oxc-project/oxc",
      ),
    ).rejects.toThrow("no");
  });
});

describe("repositoryPublic", () => {
  it("is true only for a repository GitHub reports public", async () => {
    expect(
      await repositoryPublic(
        endpoint(() => ({ data: { private: false } })),
        "a/b",
      ),
    ).toBe(true);
    expect(
      await repositoryPublic(
        endpoint(() => ({ data: { private: true } })),
        "a/b",
      ),
    ).toBe(false);
  });

  it("is false for a repository GitHub does not find, and throws on any other failure", async () => {
    expect(
      await repositoryPublic(
        endpoint(() => ({}), 404),
        "a/b",
      ),
    ).toBe(false);
    await expect(
      repositoryPublic(
        endpoint(() => ({}), 500),
        "a/b",
      ),
    ).rejects.toThrow("no");
  });
});
