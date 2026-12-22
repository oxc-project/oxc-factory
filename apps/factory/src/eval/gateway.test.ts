import { describe, expect, it } from "vite-plus/test";
import { ACTIVATE_SKILL } from "../skills.ts";
import type { EvalMessage } from "./harness.ts";
import {
  ACCOUNT_ID_ENV,
  API_TOKEN_ENV,
  gatewayCredentials,
  gatewayTools,
  toModelMessages,
  toToolCalls,
} from "./gateway.ts";
import {
  LOAD_SKILL,
  LOAD_SKILL_DESCRIPTION,
  REPORT_PLAN,
  RUN_COMMAND,
  RUN_COMMAND_DESCRIPTION,
  reportPlanTool,
} from "./tools.ts";

describe("gatewayCredentials", () => {
  it("reads the account and the token from the environment", () => {
    expect(
      gatewayCredentials({ [ACCOUNT_ID_ENV]: " account ", [API_TOKEN_ENV]: "token\n" }),
    ).toEqual({ ok: true, credentials: { accountId: "account", apiToken: "token" } });
  });

  it("names every missing variable, and defaults to none", () => {
    const both = gatewayCredentials({});
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.error).toContain(ACCOUNT_ID_ENV);
      expect(both.error).toContain(API_TOKEN_ENV);
    }
    const token = gatewayCredentials({ [ACCOUNT_ID_ENV]: "account" });
    expect(token.ok).toBe(false);
    if (!token.ok) {
      expect(token.error).toContain(API_TOKEN_ENV);
      expect(token.error).not.toContain(ACCOUNT_ID_ENV);
    }
    expect(gatewayCredentials({ [ACCOUNT_ID_ENV]: " ", [API_TOKEN_ENV]: "token" }).ok).toBe(false);
  });
});

describe("gatewayTools", () => {
  it("offers activate_skill with the production name, description and input", () => {
    expect(LOAD_SKILL).toBe(ACTIVATE_SKILL);
    const tools = gatewayTools({
      system: "",
      messages: [],
      tools: [RUN_COMMAND, LOAD_SKILL],
      output: reportPlanTool,
    });
    expect(Object.keys(tools)).toEqual([RUN_COMMAND, LOAD_SKILL, REPORT_PLAN]);
    expect(tools[LOAD_SKILL]?.description).toBe(LOAD_SKILL_DESCRIPTION);
    expect(tools[RUN_COMMAND]?.description).toBe(RUN_COMMAND_DESCRIPTION);
    expect(tools[LOAD_SKILL]?.inputSchema).toBeDefined();
  });

  it("leaves out a tool its turn does not name, so the model cannot call one the harness refuses", () => {
    const tools = gatewayTools({
      system: "",
      messages: [],
      tools: [REPORT_PLAN],
      output: reportPlanTool,
    });
    expect(Object.keys(tools)).toEqual([REPORT_PLAN]);
  });
});

describe("toModelMessages", () => {
  const call = { id: "call-1", name: "run_command", input: { command: "ls" } };

  it("converts the conversation the harness keeps into the AI SDK's messages", () => {
    const messages: EvalMessage[] = [
      { role: "user", text: "Plan it." },
      { role: "assistant", text: "Reading.", toolCalls: [call] },
      { role: "tool", call, result: "Exit code: 0" },
    ];
    expect(toModelMessages(messages)).toEqual([
      { role: "user", content: "Plan it." },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading." },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "run_command",
            input: { command: "ls" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "run_command",
            output: { type: "text", value: "Exit code: 0" },
          },
        ],
      },
    ]);
  });

  it("leaves out an assistant step that said nothing and called nothing", () => {
    expect(toModelMessages([{ role: "assistant", text: " ", toolCalls: [] }])).toEqual([]);
  });
});

describe("toToolCalls", () => {
  it("keeps each call's id, name and input", () => {
    expect(
      toToolCalls([{ toolCallId: "c1", toolName: "fetch_url", input: { url: "https://x" } }]),
    ).toEqual([{ id: "c1", name: "fetch_url", input: { url: "https://x" } }]);
  });
});
