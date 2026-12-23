import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  NOTICE_SCHEMA_ISSUES,
  SCHEMA_ISSUES_NAMED,
  maskedPath,
  readSchemaIssues,
  renderSchemaIssues,
} from "./schema-issues.ts";

/** A captain's report, near enough: a tagged union of two actions, each with a shared `note`. */
const action = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("open_issue"),
    title: z.string(),
    related: z.array(z.number()).optional(),
    note: z.string(),
  }),
  z.object({ action: z.literal("triage"), issue: z.number(), note: z.string() }),
]);

const schema = z.object({
  tasks: z.array(
    z.object({
      title: z.string().max(10),
      size: z.enum(["S", "M", "L"]),
      done: z.array(z.string().max(300)).min(1),
    }),
  ),
  actions: z.array(action).optional(),
});

describe("maskedPath", () => {
  it("names a declared key and an index, and masks a key the model invented", () => {
    expect(maskedPath(["tasks", 0, "title"], schema)).toBe("tasks[0].title");
    expect(maskedPath(["tasks", 0, "done", 0], schema)).toBe("tasks[0].done[0]");
    expect(maskedPath(["tasks", 0, "invented"], schema)).toBe("tasks[0].?");
    expect(maskedPath(["invented"], schema)).toBe("?");
    expect(maskedPath([], schema)).toBe("(the whole output)");
  });

  it("walks a discriminated union, and names the keys its options declare", () => {
    // Without walking the union, a wrong discriminator would show as `actions[0].?`.
    expect(maskedPath(["actions", 0, "action"], schema)).toBe("actions[0].action");
    expect(maskedPath(["actions", 0, "note"], schema)).toBe("actions[0].note");
    // A key only one option declares is still the schema's own word.
    expect(maskedPath(["actions", 0, "issue"], schema)).toBe("actions[0].issue");
    expect(maskedPath(["actions", 0, "related", 0], schema)).toBe("actions[0].related[0]");
    expect(maskedPath(["actions", 0, "invented"], schema)).toBe("actions[0].?");
  });

  it("unwraps a wrapper and a pipe on the way", () => {
    const wrapped = z.object({
      task: z.object({ title: z.string() }).optional(),
      option: z.preprocess((value) => value, z.object({ text: z.string() })),
    });
    expect(maskedPath(["task", "title"], wrapped)).toBe("task.title");
    expect(maskedPath(["option", "text"], wrapped)).toBe("option.text");
  });
});

describe("readSchemaIssues", () => {
  it("names an enum's allowed values and a limit's number, with the path masked", () => {
    const parsed = schema.safeParse({
      tasks: [{ size: "XL", title: "x".repeat(11), done: [] }],
    });
    if (parsed.success) throw new Error("the report should not have parsed");
    const read = readSchemaIssues(parsed.error, schema, SCHEMA_ISSUES_NAMED);
    expect(read).toEqual({
      named: [
        { path: "tasks[0].title", code: "too_big", maximum: 10 },
        { path: "tasks[0].size", code: "invalid_value", values: ["S", "M", "L"] },
        { path: "tasks[0].done", code: "too_small", minimum: 1 },
      ],
      more: 0,
    });
    expect(renderSchemaIssues(read)).toBe(
      [
        "tasks[0].title: at most 10",
        "tasks[0].size: one of S, M, L",
        "tasks[0].done: at least 1",
      ].join("\n"),
    );
  });

  it("reads a wrong discriminator's allowed values from `options`", () => {
    const parsed = schema.safeParse({ tasks: [], actions: [{ action: "close" }] });
    if (parsed.success) throw new Error("the report should not have parsed");
    const read = readSchemaIssues(parsed.error, schema, SCHEMA_ISSUES_NAMED);
    expect(read).toEqual({
      named: [
        { path: "actions[0].action", code: "invalid_union", values: ["open_issue", "triage"] },
      ],
      more: 0,
    });
    expect(renderSchemaIssues(read)).toBe("actions[0].action: one of open_issue, triage");
  });

  it("says when the limit itself is refused too", () => {
    const limits = z.object({ history: z.number().positive(), share: z.number().lt(1) });
    const parsed = limits.safeParse({ history: 0, share: 1 });
    if (parsed.success) throw new Error("the report should not have parsed");
    const read = readSchemaIssues(parsed.error, limits, SCHEMA_ISSUES_NAMED);
    expect(read).toEqual({
      named: [
        { path: "history", code: "too_small", minimum: 0, exclusive: true },
        { path: "share", code: "too_big", maximum: 1, exclusive: true },
      ],
      more: 0,
    });
    expect(renderSchemaIssues(read)).toBe("history: more than 0\nshare: less than 1");
  });

  it("names as many issues as it is told to, and counts the rest", () => {
    const list = z.array(z.enum(["S"]));
    const parsed = list.safeParse(Array.from({ length: 25 }, () => "XL"));
    if (parsed.success) throw new Error("the report should not have parsed");
    // A prompt or a log names 20.
    expect(SCHEMA_ISSUES_NAMED).toBe(20);
    const twenty = readSchemaIssues(parsed.error, list, SCHEMA_ISSUES_NAMED);
    expect(twenty.named).toHaveLength(20);
    expect(twenty.more).toBe(5);
    expect(twenty.named[19]).toEqual({ path: "[19]", code: "invalid_value", values: ["S"] });
    expect(renderSchemaIssues(twenty).split("\n").at(-1)).toBe("and 5 more");
    // The planner's failure notice names 3.
    expect(NOTICE_SCHEMA_ISSUES).toBe(3);
    const three = readSchemaIssues(parsed.error, list, NOTICE_SCHEMA_ISSUES);
    expect(three.named).toHaveLength(3);
    expect(three.named[2]).toEqual({ path: "[2]", code: "invalid_value", values: ["S"] });
    expect(three.more).toBe(22);
    expect(renderSchemaIssues(three).split("\n").at(-1)).toBe("and 22 more");
  });

  it("names no key of an `unrecognized_keys` issue, and never an issue's message", () => {
    const strict = z.object({ title: z.string() }).strict();
    const parsed = strict.safeParse({ title: "One change.", inventedKey: "the model's own words" });
    if (parsed.success) throw new Error("the report should not have parsed");
    const read = readSchemaIssues(parsed.error, strict, SCHEMA_ISSUES_NAMED);
    // The issue carries its keys and a message; the factory reads neither.
    expect(read).toEqual({
      named: [{ path: "(the whole output)", code: "unrecognized_keys" }],
      more: 0,
    });
    const text = renderSchemaIssues(read);
    expect(text).toBe("(the whole output): unrecognized_keys");
    expect(text).not.toContain("inventedKey");
    expect(text).not.toContain("Unrecognized");
    // A message can quote the report, so it never reaches the line either.
    const error = new z.ZodError([
      {
        path: ["tasks", 0, "title"],
        code: "invalid_type",
        expected: "string",
        message: "the model wrote SECRET OUTPUT here",
      },
    ]);
    const masked = renderSchemaIssues(readSchemaIssues(error, schema, SCHEMA_ISSUES_NAMED));
    expect(masked).toBe("tasks[0].title: expected string");
    expect(masked).not.toContain("SECRET OUTPUT");
  });

  it("names nothing for a cause that is not a Zod error", () => {
    const empty = { named: [], more: 0 };
    expect(readSchemaIssues(null, schema, SCHEMA_ISSUES_NAMED)).toEqual(empty);
    expect(readSchemaIssues("invalid", schema, SCHEMA_ISSUES_NAMED)).toEqual(empty);
    expect(readSchemaIssues({ issues: "x" }, schema, SCHEMA_ISSUES_NAMED)).toEqual(empty);
    expect(readSchemaIssues({ issues: [null, 5, { path: [] }] }, schema, 20)).toEqual(empty);
    expect(renderSchemaIssues(empty)).toBe("");
  });
});
