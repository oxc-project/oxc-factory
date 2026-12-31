import { generateText } from "ai";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { BUILD_MODEL, languageModel, REVIEW_MODEL } from "./model.ts";

afterEach(() => vi.unstubAllGlobals());

it("calls the models' own account with its token, and falls back there", async () => {
  const calls: { url: string; auth: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, auth: request.headers.get("Authorization") });
    if (request.url.endsWith(REVIEW_MODEL)) return new Response("down", { status: 500 });
    return Response.json({
      result: {
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      success: true,
      errors: [],
      messages: [],
    });
  });
  const env = { AI_GATEWAY_ACCOUNT_ID: "models", AI_GATEWAY_API_TOKEN: "secret" } as Env;
  const { text } = await generateText({
    model: languageModel(env, REVIEW_MODEL),
    prompt: "Say ok.",
    maxRetries: 0,
  });
  expect(text).toBe("ok");
  const api = "https://api.cloudflare.com/client/v4/accounts/models/ai/run";
  expect(new Set(calls.map((call) => call.url))).toEqual(
    new Set([`${api}/${REVIEW_MODEL}`, `${api}/${BUILD_MODEL}`]),
  );
  expect(new Set(calls.map((call) => call.auth))).toEqual(new Set(["Bearer secret"]));
});
