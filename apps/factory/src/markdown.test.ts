import { describe, expect, it } from "vite-plus/test";
import { absolutize } from "./markdown.ts";

describe("absolutize", () => {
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
