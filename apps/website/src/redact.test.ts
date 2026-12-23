import { describe, expect, test } from "vite-plus/test";
import { REDACTED, redactedJson, redactSecrets, withoutAccount } from "./redact.ts";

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

  test("redacts the newer App token whole, which holds a JWT", () => {
    const token = "ghs_1234567_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NTY3In0.c2lnbmF0dXJl-X_y";
    expect(redactSecrets(`token ${token} end`)).toBe(`token ${REDACTED} end`);
    // The factory keeps a long output's tail, which may start inside the token.
    expect(redactSecrets(`${token.slice(8)} end`)).toBe(`567_${REDACTED} end`);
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

describe("redactedJson", () => {
  test("redacts a token after a newline, which the JSON text escapes", () => {
    const json = redactedJson({
      message: "fatal: failed\nghs_0123456789abcdefghij",
      header: ["failed\nAuthorization: Basic abcdef"],
    });
    expect(JSON.parse(json)).toEqual({
      message: `fatal: failed\n${REDACTED}`,
      header: [`failed\nAuthorization: Basic ${REDACTED}`],
    });
  });

  test("stays JSON when a quote follows the secret", () => {
    const json = redactedJson({ note: 'curl -H "Authorization: Bearer abc" x' }, 2);
    expect(JSON.parse(json)).toEqual({
      note: `curl -H "Authorization: Bearer ${REDACTED}" x`,
    });
  });
});

test("withoutAccount takes the account id out of every API path in a text", () => {
  expect(withoutAccount("/accounts/0123abcd/workflows/build/instances/x")).toBe(
    "/accounts/…/workflows/build/instances/x",
  );
  expect(withoutAccount("Could not route to /client/v4/accounts/0123abcd/x, retry")).toBe(
    "Could not route to /client/v4/accounts/…/x, retry",
  );
  expect(withoutAccount("/accounts?per_page=1")).toBe("/accounts?per_page=1");
});
