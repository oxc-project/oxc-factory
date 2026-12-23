import { describe, expect, test } from "vite-plus/test";
import { REDACTED, redactSecrets } from "./redact.ts";

describe("redactSecrets", () => {
  test("redacts the GitHub tokens a command may print", () => {
    for (const token of [
      "ghs_0123456789abcdefghij",
      "ghp_0123456789abcdefghij",
      "ghu_0123456789abcdefghij",
      "gho_0123456789abcdefghij",
      "ghr_0123456789abcdefghij",
      "github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
    ]) {
      const text = `$ echo $TOKEN\n${token}\n`;
      expect(redactSecrets(text)).toBe(`$ echo $TOKEN\n${REDACTED}\n`);
    }
  });

  test("keeps a word that only looks like a token prefix", () => {
    const text = "ghs_ is the prefix of an App token, and ghs_short is too short";
    expect(redactSecrets(text)).toBe(text);
  });

  test("redacts the token of a git URL, keeping the URL around it", () => {
    const url = "https://x-access-token:ghs_0123456789abcdefghij@github.com/oxc-project/oxc.git";
    expect(redactSecrets(`fatal: ${url}: not found`)).toBe(
      `fatal: https://x-access-token:${REDACTED}@github.com/oxc-project/oxc.git: not found`,
    );
  });

  test("redacts an authorization header in base64 and in clear", () => {
    expect(
      redactSecrets(
        "http.https://github.com/.extraheader=Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzXzAxMjM0NTY3ODlhYmNkZWZnaGlq",
      ),
    ).toBe(`http.https://github.com/.extraheader=Authorization: Basic ${REDACTED}`);
    expect(redactSecrets("authorization: bearer abc.def")).toBe(
      `authorization: bearer ${REDACTED}`,
    );
    expect(redactSecrets("Authorization: token abcdef")).toBe(`Authorization: token ${REDACTED}`);
  });

  test("leaves text with no credential in it alone", () => {
    const text = [
      "$ git status --short",
      " M apps/website/src/run-view.ts",
      "exit 0",
      '{"issue": 256, "token": "not a credential shape"}',
    ].join("\n");
    expect(redactSecrets(text)).toBe(text);
  });
});
