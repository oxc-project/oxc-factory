import { describe, expect, it } from "vite-plus/test";
import {
  absolutize,
  agentMarkdown,
  blobLink,
  fence,
  inlineCode,
  neutralize,
  neutralizeAfterKeyword,
  neutralizeTitle,
  verbatimFence,
} from "./markdown.ts";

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

  it("defuses every closing keyword, whatever reference follows it", () => {
    for (const text of [
      "Closes #12",
      "This fixes #3 too.",
      "fixed: #4",
      "RESOLVES oxc-project/oxc#5",
      "Resolve oxc-project/oxc#5 and #6",
      "resolved GH-6",
      "close https://github.com/o/r/issues/7",
      "Fixes <https://github.com/o/r/issues/7>",
      "Fixes www.github.com/o/r/issues/7",
      "Fixes \\#7",
      'Fixes "#7"',
      "Fixes [#8](https://github.com/o/r/issues/8)",
      "**Fixes** #9",
      "__Fixes__ #9",
      "fix#1",
      "It fixes the crash.",
      "Closed the file handle.",
      "auto-fix: x",
      "\u00e9fixes #7",
      "\u4e2dFixes #7",
      "\u017ffixes #7",
      "\u212Aclose #7",
    ]) {
      const safe = neutralize(text);
      expect(safe).not.toMatch(/close|fix|resolve/i);
      expect(safe.replaceAll("\u200b", "")).toBe(text);
    }
  });

  it("defuses a conventional-commit fix type outside a title", () => {
    for (const text of [
      "fix: typo",
      "fix(parser): crash",
      "fix: &num;7",
      "fix: [x][1]\n\n[1]: https://github.com/o/r/issues/7",
      "fix: <a\nhref=https://github.com/o/r/issues/7>x</a>",
    ]) {
      expect(neutralize(text)).toMatch(/^f\u200bix/);
    }
  });

  it("defuses the fi ligature", () => {
    expect(neutralize("\ufb01xes #7")).toBe("\ufb01\u200bxes #7");
  });

  it("leaves longer words that contain a closing keyword alone", () => {
    for (const text of [
      "prefix #1",
      "a fixture",
      "enclosed #2",
      "the closet",
      "a resolver",
      "Fixups",
    ]) {
      expect(neutralize(text)).toBe(text);
    }
  });

  it("leaves closing keywords in URLs, domains and paths alone", () => {
    for (const text of [
      "[x](https://github.com/o/r/blob/abc/src/fix.rs)",
      "See fix.rs and src/fix/a.ts.",
      "https://example.com/closed/x?q=fixed+y&a=resolve-z",
      "a fix-up, fix_it and fix%20it",
    ]) {
      expect(neutralize(text)).toBe(text);
      expect(neutralize(text, { comment: true })).toBe(text);
    }
    expect(agentMarkdown("[x](src/fix.rs) and [y](closes/b.ts)", "o/r", "abc")).toBe(
      "[x](https://github.com/o/r/blob/abc/src/fix.rs) and [y](https://github.com/o/r/blob/abc/closes/b.ts)",
    );
  });

  it("leaves a closing keyword that ends a URL's path, query value or anchor alone", () => {
    for (const text of [
      "[dir](https://github.com/o/r/tree/main/src/fix)",
      "https://github.com/o/r/pulls?state=closed&x=1",
      "[x](README.md#fixes)",
      "See <https://x.com/a/fixes>, <https://x.com/a/fixes>. and <https://x.com/a/fixes> for more.",
      "(https://x.com/a/fix) #1",
      "[a](?q=fix) [b](x.fix)",
    ]) {
      expect(neutralize(text), text).toBe(text);
      expect(neutralize(text, { comment: true }), text).toBe(text);
    }
    expect(agentMarkdown("[x](src/fix)", "o/r", "abc")).toBe(
      "[x](https://github.com/o/r/blob/abc/src/fix)",
    );
    expect(inlineCode("crates/x/src/fix/a.ts")).toBe("`crates/x/src/fix/a.ts`");
  });

  it("leaves a closing keyword that ends a URL at the end of the text alone only on request", () => {
    for (const text of ["https://x.com/a/fix", "<https://x.com/a/fixes>", "1.0/fixes"]) {
      expect(neutralize(text, { ownTextAfter: true }), text).toBe(text);
      expect(neutralize(text, { comment: true, ownTextAfter: true }), text).toBe(text);
      // In a comment nothing closes, so the URL keeps working.
      expect(neutralize(text, { comment: true }), text).toBe(text);
      // Whatever comes next may be agent text, such as a table's next cell.
      expect(neutralize(text), text).not.toMatch(/\bfix/);
    }
    // In a comment, also before the backtick that closes the path's inline code; elsewhere, or
    // with a space or a reference after the keyword, it is defused.
    expect(neutralize("changed to `release/fix` after", { comment: true })).toBe(
      "changed to `release/fix` after",
    );
    expect(neutralize("changed to `release/fix` after")).toBe(
      "changed to `release/f\u200bix` after",
    );
    expect(neutralize("see release/fix #7", { comment: true })).toBe("see release/f\u200bix #7");
    expect(neutralize("fix`", { comment: true })).toBe("f\u200bix`");
    // Rendering drops the closing backticks, so the caller's next text follows the keyword.
    expect(inlineCode("crates/x/src/fix")).toBe("`crates/x/src/f\u200bix`");
  });

  it("defuses a closing keyword that ends a URL or that markup may follow", () => {
    for (const text of [
      "https://x.com/fix #1",
      "<https://x.com/fixes> #1",
      "<https://x.com/fixes>: #1",
      "<https://x.com/fixes>\n#1",
      "<https://x.com/fixes> GH-1",
      "<https://x.com/fixes>*  #1*",
      "<https://x.com/fixes>&#32;#1",
      "https://x.com/a/fix: #1",
      "https://x.com/a/fix&#32;#1",
      "https://x.com/a/fix&nbsp;#1",
      "https://x.com/a/fix\n#1",
      "https://x.com/a/fix* #1*",
      "a/fix] #1",
      "fix. #1",
      "fix.#1",
      "fix-#1",
      "fix_ #1",
      "_fix_ #1",
      "fix&nbsp;#1",
      "fix\\.x",
      "fix:x",
    ]) {
      expect(neutralize(text), text).not.toMatch(/\bfix/);
      expect(neutralize(text, { comment: true }), text).not.toMatch(/\bfix/);
    }
  });

  it("in a comment, leaves closing keywords in fenced code blocks alone", () => {
    expect(
      neutralize(
        "Use `@param`, fixes #1:\n```suggestion\n/** @param x */ // fixes #12\nPromise.resolve()\n```\nfixes #2\n````\n```\nclose()\n````",
        { comment: true },
      ),
    ).toBe(
      "Use `@\u200bparam`, f\u200bixes #1:\n```suggestion\n/** @\u200bparam x */ // fixes #12\nPromise.resolve()\n```\nf\u200bixes #2\n````\n```\nclose()\n````",
    );
    expect(neutralize("Then:\r\n```\r\nfix(x)\r\n  ```  \r\nfix", { comment: true })).toBe(
      "Then:\r\n```\r\nfix(x)\r\n  ```  \r\nf\u200bix",
    );
    expect(neutralize("`<!-- marker -->`", { comment: true })).not.toContain("<!--");
  });

  it("in a comment, leaves a first-line fence alone when the text starts a line", () => {
    const text = "```suggestion\nPromise.resolve() // fixes #12\n```\nfixes #2";
    expect(neutralize(text, { comment: true, startsLine: true })).toBe(
      "```suggestion\nPromise.resolve() // fixes #12\n```\nf\u200bixes #2",
    );
    // The caller may have put text before the first line, so the fence may open nothing.
    expect(neutralize(text, { comment: true })).toBe(
      "```suggestion\nPromise.r\u200besolve() // f\u200bixes #12\n```\nf\u200bixes #2",
    );
    // Only for comments: a pull request body defuses its fences anyway.
    expect(neutralize(text, { startsLine: true })).toContain("f\u200bixes #12");
  });

  it("defuses closing keywords in inline code, and in the fenced code of a pull request body", () => {
    expect(neutralize("Use `Promise.resolve()`.", { comment: true })).toBe(
      "Use `Promise.r\u200besolve()`.",
    );
    // A squash commit message can be the body as plain text, where this closes #12.
    expect(neutralize("Then:\n```\nfixes #12\n```")).toBe("Then:\n```\nf\u200bixes #12\n```");
  });

  it("defuses every keyword when it is not sure where the fences are", () => {
    for (const text of [
      "Use `@x fixes #1`.",
      "Also:\n~~~\nclose(@x) fixes #1\n~~~",
      "Unterminated:\n````\n@x fixes #1",
      // The first line follows the factory's text, so this fence opens no block.
      "```\n@x fixes #1\n```",
      "x\n```\na\n   ```\n@x fixes #1\n```",
      "`a\nb` @x fixes #1 `c`",
      "a ```\n\n@x fixes #1 ```",
      "\\`@x fixes #1`",
      '<span title="`">@x fixes #1`</span>',
      "[a](/x '`') @x fixes #1 `",
      "[a](b(c)`d) @x fixes #1 `",
      "[a]: /u '`'\n@x fixes #1 `",
      "see http://a.b/` @x fixes #1 `",
      "| `a | @x fixes #1 | b` |",
      "x\n~~~\n```\n~~~\n@x fixes #1\n```",
      // A fence indented under a list item ends with the item at the unindented line.
      "Intro\n- item\n  ```\n@x fixes #1\n  ```",
      "x\n  ```\n@x fixes #1\n  ```",
      // GitHub ends a line at a lone carriage return too.
      "x `\r\r@x fixes #1\r`",
      "x\r```\ra\r```\r@x fixes #1\r```",
      // An indented or first-line tilde fence hides a backtick fence that opens nothing.
      "x\n ~~~\n```\n~~~\n@x fixes #1\n```",
      "~~~\n```\n~~~\n@x fixes #1\n```",
      // In an HTML block, a fence line is HTML, until the block ends.
      "x\n<pre>\n```\n</pre>\n@x fixes #1\n```",
      "x\n- <pre>\n```\n</pre>\n@x fixes #1\n```",
      "x\n<!--\n```\n-->\n@x fixes #1\n```",
      // A fence in a block quote, or indented as code, opens nothing at column 0.
      "x\n> ```\n```\n@x fixes #1\n```",
      "x\n    ```\n```\n@x fixes #1\n```",
      "x\n\t```\n@x fixes #1\n```",
    ]) {
      for (const posted of [text, `- **Blocking** a.ts: ${text}`]) {
        for (const options of [{}, { comment: true }]) {
          const out = neutralize(posted, options);
          expect(out, posted).not.toMatch(/@[A-Za-z0-9]/);
          expect(out, posted).not.toMatch(/\bfixes #1/);
        }
      }
      // At the start of a line, a first-line fence opens a block, so that one case is code.
      if (text !== "```\n@x fixes #1\n```") {
        const out = neutralize(text, { comment: true, startsLine: true });
        expect(out, text).not.toMatch(/@[A-Za-z0-9]/);
        expect(out, text).not.toMatch(/\bfixes #1/);
      }
    }
  });
});

describe("agentMarkdown", () => {
  it("keeps a relative link to a scoped package working", () => {
    expect(agentMarkdown("See [x](packages/@scope/x) @y.", "o/r", "abc")).toBe(
      "See [x](https://github.com/o/r/blob/abc/packages/%40scope/x) @\u200by.",
    );
  });

  it("does not throw on a lone surrogate", () => {
    expect(agentMarkdown("[x](a\ud800.ts)", "o/r", "abc")).toBe(
      "[x](https://github.com/o/r/blob/abc/a%EF%BF%BD.ts)",
    );
  });
});

describe("neutralizeTitle", () => {
  it("leaves a title's conventional-commit fix type alone", () => {
    for (const text of [
      "fix: typo",
      "fix(factory): keep the last line",
      "fix(a/b)!: drop x",
      "fix(linter,parser): crash",
      "fix(c#): crash",
      "fix: no-foo false positive",
      "fix: 2024 regression",
      "fix: crash",
      "fix(parser): panic on empty input",
      "fix(Issues): crash",
      "fix(parser): don't panic",
      "fix: can't parse",
      "fix: crash.",
      "fix: crash, again",
      "fix: crash; again",
      "fix(parser): Panic: on empty input",
      "fix: don't.",
    ]) {
      expect(neutralizeTitle(text)).toBe(text);
    }
    expect(neutralizeTitle("fix(@oxc-project/types): wrong")).toBe(
      "fix(@\u200boxc-project/types): wrong",
    );
    expect(neutralizeTitle("fix: a and fixes #7")).toBe("fix: a and f\u200bixes #7");
  });

  it("defuses a fix type that a reference or markup follows", () => {
    for (const text of [
      "fix: #7",
      "fix: GH-7",
      "fix: o/r#7",
      "fix: `#7`",
      "fix: https://github.com/o/r/issues/7",
      "fix: github.com/o/r/pull/7",
      "fix: &num;7",
      "fix: <a href=x>",
      "fix: [x][1]",
      "fix: [x](https://github.com/o/r/issues/7)",
      "fix: [x][1]\n\n[1]: https://github.com/o/r/issues/7",
      "fix(x): #7",
      "fix(#7): word",
      "fix(o/r#7): word",
      "fix(a b): word",
      "fix(&num;7): word",
      "fix(GH-7): word",
      "fix(www.github.com/o/r/issues/7): word",
      "fix(https://github.com/o/r/issues/7): word",
      "fix(github.com/o/r/pull/7): word",
      "fix: www.github.com/o/r/issues/7",
      "fix: (#7)",
      "fix:  #7",
      "fix: o/r&#x23;7 crash",
      "fix: o/r&num;7 crash",
      "fix: GH&#x2D;7",
      "fix: x&num;7",
      "fix: github.com/o/r/Issues/7",
      "fix: GITHUB.COM/O/R/PULL/7",
      "fix(github.com/o/r/Issues/7): word",
      "fix(GITHUB.COM/O/R/PULL/7): word",
      "fix(gh-7): word",
      "fix: word\r[1]: https://github.com/o/r/issues/7",
      "fix: word\u2028[1]: https://github.com/o/r/issues/7",
      "fix: [linter] crash",
      "fix: `no-foo` false positive",
      'fix: "x" is undefined',
      "fix: GH-7.",
      "fix: crash.#7",
      "fix: crash:#7",
      "fix: x'#7",
      "fix: crash..",
      "fix: 'x",
      "fix: x'",
      "fix: x''y",
      "fix: a:b",
      "fix: crash.\r[1]: https://github.com/o/r/issues/7",
      "fix: 1.2 regression",
      "fix: I/O error on Windows",
      "fix(parser): src/foo.ts panics",
      "fix:",
      "fix: ",
      "Fixes: crash",
      "x fix: typo",
    ]) {
      const safe = neutralizeTitle(text);
      expect(safe).not.toMatch(/fix/i);
      expect(safe.replaceAll("\u200b", "")).toBe(text);
    }
  });
});

describe("neutralizeAfterKeyword", () => {
  it("defuses anything but a plain first word", () => {
    for (const text of [
      "#9 crashes",
      "GH-9 crashes",
      "o/r#9",
      "https://github.com/o/r/issues/9",
      "&num;9 crashes",
      "<a href=x>",
      "[x][1] crashes",
      "o/r&#x23;9 crashes",
      "GH&#x2D;9",
      "github.com/o/r/Issues/9",
      "word\r[1]: https://github.com/o/r/issues/9",
      "[linter] crash",
      "C# crash",
      "GH-9.",
      "crash.#9",
      "x'#9",
    ]) {
      expect(neutralizeAfterKeyword(text)).toBe(`\u200b${text}`);
    }
    for (const text of [
      "crash in #9",
      "no-foo crashes",
      "crash",
      "can't parse",
      "Panic: x",
      "crash.",
    ]) {
      expect(neutralizeAfterKeyword(text)).toBe(text);
    }
    expect(neutralizeAfterKeyword("fixes #3")).toBe("f\u200bixes #3");
  });
});

describe("verbatimFence", () => {
  it("keeps the text exactly, and cannot be closed by it", () => {
    const text = " ```\n-<!-- x -->\n \n";
    expect(verbatimFence(text, "diff")).toBe(`\`\`\`\`diff\n${text}\`\`\`\``);
    expect(verbatimFence("a")).toBe("```\na\n```");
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
  it("cannot be closed by the coded text, which keeps its backticks", () => {
    expect(inlineCode("a`b``c")).toBe("```a`b``c```");
    expect(inlineCode("echo `x`")).toBe("`` echo `x` ``");
    expect(inlineCode(" a ")).toBe("`  a  `");
    expect(inlineCode("")).toBe("` `");
  });

  it("cannot break out of its line, and keeps its other whitespace", () => {
    expect(inlineCode("a.ts\n\n# Heading\r\n@org/team")).toBe("`a.ts  # Heading @org/team`");
    expect(inlineCode("a  b.sh")).toBe("`a  b.sh`");
  });

  it("defuses closing keywords, except in URLs and paths", () => {
    expect(inlineCode("fixes #4123 regression")).toBe("`f\u200bixes #4123 regression`");
    expect(inlineCode("src/fix.rs")).toBe("`src/fix.rs`");
    expect(inlineCode("@org/team")).toBe("`@org/team`");
  });

  it("in a comment, leaves closing keywords alone", () => {
    expect(inlineCode("cargo test resolve", { comment: true })).toBe("`cargo test resolve`");
    expect(inlineCode("fixes #4123 <!-- x -->", { comment: true })).toBe(
      "`fixes #4123 <\u200b!-- x -->`",
    );
    expect(blobLink("o/r", "abc", "src/fix", 0, { comment: true })).toBe(
      "[`src/fix`](https://github.com/o/r/blob/abc/src/fix)",
    );
    expect(blobLink("o/r", "abc", "fix", 2, { comment: true })).toBe(
      "[`fix:2`](https://github.com/o/r/blob/abc/fix#L2)",
    );
    expect(blobLink("o/r", "abc", "fix", 2)).toBe(
      "[`f\u200bix:2`](https://github.com/o/r/blob/abc/fix#L2)",
    );
  });

  it("defuses HTML comments", () => {
    expect(inlineCode("<!-- marker -->")).not.toContain("<!--");
    expect(fence("<!-- marker -->")).not.toContain("<!--");
  });
});

describe("blobLink", () => {
  it("links a path, at a line, at the commit", () => {
    expect(blobLink("o/r", "abc", "./src/a b.ts", 3)).toBe(
      "[`src/a b.ts:3`](https://github.com/o/r/blob/abc/src/a%20b.ts#L3)",
    );
    expect(blobLink("o/r", "abc", "src/a.ts")).toBe(
      "[`src/a.ts`](https://github.com/o/r/blob/abc/src/a.ts)",
    );
  });

  it("cannot end the link target early or leave a mention behind it", () => {
    const link = blobLink("o/r", "abc", "x)@org/team", 1);
    expect(link).toBe("[`x)@org/team:1`](https://github.com/o/r/blob/abc/x%29%40org/team#L1)");
    // Outside the code span and the target, nothing is left.
    expect(link.replace(/^\[`[^`]*`\]\([^()\s]*\)$/, "")).toBe("");
  });

  it("keeps a path with line breaks on one line", () => {
    expect(blobLink("o/r", "abc", "a\n- b`.ts")).toBe(
      "[``a - b`.ts``](https://github.com/o/r/blob/abc/a%0A-%20b%60.ts)",
    );
  });

  it("does not link a path out of the repository", () => {
    expect(blobLink("o/r", "abc", "../../../../evil/repo", 2)).toBe("`../../../../evil/repo:2`");
    expect(blobLink("o/r", "abc", "a/./b")).toBe("`a/./b`");
  });

  it("does not throw on a lone surrogate", () => {
    expect(blobLink("o/r", "abc", "a\ud800.ts")).toBe(
      "[`a\ufffd.ts`](https://github.com/o/r/blob/abc/a%EF%BF%BD.ts)",
    );
  });
});
