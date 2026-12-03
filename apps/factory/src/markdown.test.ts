import { describe, expect, it } from "vite-plus/test";
import { absolutize, fence, inlineCode, neutralize } from "./markdown.ts";

describe("absolutize", () => {
  it("rewrites relative repository paths to the commit's blob URL", () => {
    expect(
      absolutize(
        "[Run an agent workflow](.github/workflows/run.yml), [route()](./apps/factory/src/triage/webhook.ts) and [labels](/labels.ts)",
        "oxc-project/oxc-factory",
        "0123456789abcdef",
      ),
    ).toBe(
      "[Run an agent workflow](https://github.com/oxc-project/oxc-factory/blob/0123456789abcdef/.github/workflows/run.yml), " +
        "[route()](https://github.com/oxc-project/oxc-factory/blob/0123456789abcdef/apps/factory/src/triage/webhook.ts) " +
        "and [labels](https://github.com/oxc-project/oxc-factory/blob/0123456789abcdef/labels.ts)",
    );
  });

  it("leaves absolute URLs, anchors and other schemes alone", () => {
    const text =
      "[run.yml](https://github.com/o/r/blob/0123/.github/workflows/run.yml), [steps](#reproduction), [mail](mailto:a@b.c), [mirror](//example.com/x)";
    expect(absolutize(text, "o/r", "0123")).toBe(text);
  });

  it("leaves inline code alone", () => {
    const text = "Call `handlers[0](event)` first.";
    expect(absolutize(text, "o/r", "abc")).toBe(text);
  });

  it("leaves fenced code blocks alone", () => {
    const text = "```js\nhandlers[0](event);\n```";
    expect(absolutize(text, "o/r", "abc")).toBe(text);
  });

  it("rewrites the links in the prose around code", () => {
    expect(
      absolutize(
        "See [run.yml](.github/workflows/run.yml) and run `handlers[0](event)` " +
          "before [route()](apps/factory/src/webhook.ts):\n\n" +
          "```js\nhandlers[0](event); // [not a link](x.ts)\n```\n\n" +
          "Then [labels](/labels.ts).",
        "o/r",
        "abc",
      ),
    ).toBe(
      "See [run.yml](https://github.com/o/r/blob/abc/.github/workflows/run.yml) " +
        "and run `handlers[0](event)` " +
        "before [route()](https://github.com/o/r/blob/abc/apps/factory/src/webhook.ts):\n\n" +
        "```js\nhandlers[0](event); // [not a link](x.ts)\n```\n\n" +
        "Then [labels](https://github.com/o/r/blob/abc/labels.ts).",
    );
  });

  it("keeps an unterminated fenced block code to the end", () => {
    expect(absolutize("Before [link](a.ts):\n\n```js\nhandlers[0](event);", "o/r", "abc")).toBe(
      "Before [link](https://github.com/o/r/blob/abc/a.ts):\n\n```js\nhandlers[0](event);",
    );
  });

  it("closes inline code only with a backtick run of the same length", () => {
    const text = "`a``b](c.ts)` is code, not a link.";
    expect(absolutize(text, "o/r", "abc")).toBe(text);
  });

  it("keeps a fenced block open across a shorter backtick line", () => {
    expect(
      absolutize(
        "````\ncall handlers[0](event);\n```\nstill [code](x.ts)\n````\nafter [link](a.ts)",
        "o/r",
        "abc",
      ),
    ).toBe(
      "````\ncall handlers[0](event);\n```\nstill [code](x.ts)\n````\n" +
        "after [link](https://github.com/o/r/blob/abc/a.ts)",
    );
  });

  it("treats a backtick run that closes nothing as plain text", () => {
    expect(absolutize("A lone ` does not stop [link](a.ts).", "o/r", "abc")).toBe(
      "A lone ` does not stop [link](https://github.com/o/r/blob/abc/a.ts).",
    );
  });
});

describe("neutralize", () => {
  it("defuses mentions and HTML comments", () => {
    const text = neutralize("cc @octocat and @oxc-project/core <!-- oxc-factory:triage -->");
    expect(text).not.toMatch(/@[A-Za-z0-9]/);
    expect(text).not.toContain("<!--");
    expect(neutralize("email a@b.c")).not.toMatch(/@[A-Za-z0-9]/);
  });
});

describe("fence", () => {
  it("cannot be closed by the fenced text", () => {
    const fenced = fence("```\ninjected\n````", "text");
    expect(fenced.startsWith("`````text\n")).toBe(true);
    expect(fenced.endsWith("\n`````")).toBe(true);
  });
});

describe("inlineCode", () => {
  it("cannot be closed by the coded text", () => {
    expect(inlineCode("a`b``c")).toBe("`abc`");
  });
});
