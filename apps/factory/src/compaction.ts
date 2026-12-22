/**
 * The factory's compaction: what Think runs to shorten a conversation that outgrew the model's
 * context window (`SandboxAgent.contextOverflow`) before the turn is re-run on it.
 *
 * Compaction folds the older part of a conversation into one summary. Two kinds of text must not
 * reach that summary: the data the factory's prompts wrap (every tag in `WRAPPED_TAGS`, from the
 * plan agent's `<direction>` and `<body>` to the review agent's `<pull_request>` and `<files>`)
 * and the report a turn returns. A summary that repeated an issue's text would hand it to the
 * next turn as the factory's own words, which is what the wrappers exist to prevent, and one that
 * paraphrased a report would blur what a Workflow already read exactly. Both are therefore
 * replaced by a marker in the summarize prompt, so the summary records that such a message was
 * there and nothing of what it said.
 *
 * The newest message stays verbatim, and so does the turn's own prompt (`summarizeRange()`), so
 * the turn that re-runs reads its task, and the work just before it, unwrapped.
 */
import type { CompactionFunction, SessionMessage } from "agents/sessions";
import { REPORT_TOOL } from "./build/prompt.ts";
import { GUIDES_FIELD, guidePathsIn } from "./guides.ts";
import { LOAD_SKILL_TOOL } from "./skills.ts";

/**
 * Every tag the factory's prompts wrap untrusted text in, which is what a summary must not repeat:
 * the union of the tags each prompt's `escapeWrapperTags()` keeps text from closing. The plan
 * agent wraps the direction, its body and its comments (`<direction>`, `<body>`, `<comments>`,
 * `<comment>`, `<previous-plan>`), and the index of the skills it may load (`<skills>`); the
 * review and rebase agents wrap the pull request
 * (`<pull_request>`, `<body>`, `<files>`), and review a build pull request's approved task and a
 * re-review's previous findings (`<task>`, `<review>`); the build prompt wraps the plan, the task, the
 * review, a writer's `/fix` request, the skill, a gate's output and the diff since the
 * board's base (`<plan>`, `<task>`, `<review>`, `<request>`, `<skill>`, `<gate>`,
 * `<base-diff>`); the triage agent wraps the issue, its
 * comments, the other open issues and an approval (`<issue>`, `<body>`, `<comment>`,
 * `<open-issues>`, `<approval>`); the captain wraps the request it answers, the issue or pull
 * request it sits on, the issues and pull requests that links, the factory's record of earlier
 * requests and the skill (`<request>`, `<issue>`, `<pull_request>`, `<body>`, `<comments>`,
 * `<comment>`, `<files>`, `<linked>`, `<record>`, `<skill>`). Every agent extends
 * `SandboxAgent`, so every one of them compacts with this list: a prompt that starts wrapping
 * data in a new tag adds it here.
 */
export const WRAPPED_TAGS = [
  "approval",
  "base-diff",
  "body",
  "comment",
  "comments",
  "direction",
  "files",
  "gate",
  "issue",
  "linked",
  "open-issues",
  "plan",
  "previous-plan",
  "pull_request",
  "record",
  "request",
  "review",
  "skill",
  "skills",
  "task",
] as const;

/**
 * An opening wrapper tag, such as `<plan>` or `<issue number="7">`: one of `WRAPPED_TAGS`, with
 * its attributes when it has any. A word that only starts like a tag is no tag (`<planning>`), and
 * a longer tag is read as itself rather than as the shorter one it starts with (`<comments>` is
 * `comments`, not `comment`).
 */
const WRAPPED_TAG = `<(${WRAPPED_TAGS.join("|")})(?:\\s[^>]*)?>`;

/** The marker that stands in for wrapped data in a summary, naming every wrapper it carried. */
const WRAPPED_MARKER = (tags: readonly string[]) => `[wrapped data omitted: ${tags.join(", ")}]`;

/** The marker that stands in for a turn's report in a summary. */
const REPORT_MARKER = "[report omitted]";

/**
 * The note that stands in for a `load_skill` call's output in a summary: a loaded skill's body is
 * long, and the next turn can load it again, so the summary records only that the skill was read.
 */
const skillMarker = (name: string) => `skill \`${name}\` was loaded`;

/**
 * The name a `load_skill` call asked for, from its input, or "unknown" when the input names none:
 * the note a summary shows instead of the skill's text.
 */
function loadedSkillName(part: Part): string {
  const input = part.input as { name?: unknown } | null | undefined;
  return typeof input?.name === "string" && input.name !== "" ? input.name : "unknown";
}

/** The prefix the sessions library gives a compaction overlay's message id. */
const COMPACTION_PREFIX = "compaction_";

/**
 * How many of the newest messages a compaction always keeps verbatim, whatever the budget. The
 * turn's own prompt is kept besides this (see `summarizeRange()`), so one is enough.
 */
export const KEEP_RECENT_MESSAGES = 1;

/** The tokens a compaction keeps in the newest messages when the caller names no budget. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** How much of a tool's input or output one summarized message shows. */
const TOOL_TEXT_CHARS = 500;

/** A message part as the sessions library stores it, with the fields this module reads. */
type Part = SessionMessage["parts"][number];

/** Whether a part is a tool call or a tool result. */
function isToolPart(part: Part): boolean {
  return part.type.startsWith("tool-") || part.type === "dynamic-tool";
}

/**
 * A tool part's name: the field the sessions library sets when it has one, and otherwise the
 * name the part's type carries (`tool-run_command` is `run_command`).
 */
function toolNameOf(part: Part): string {
  if (typeof part.toolName === "string" && part.toolName !== "") return part.toolName;
  return part.type.startsWith("tool-") ? part.type.slice("tool-".length) : "unknown";
}

/** The text of `message`'s text parts, joined. */
function textOf(message: SessionMessage): string {
  return message.parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
}

/**
 * The wrapper tags `message` carries, as in `plan` for `<plan>`, in the order they appear, and
 * none when it carries none: the data a prompt wrapped, which a summary must not repeat. A message
 * can carry several, since a prompt wraps each kind of data in its own tag and the plan prompt's
 * holds the skill and, below it, the issue's direction.
 */
export function wrappedTags(message: SessionMessage): readonly string[] {
  const tags: string[] = [];
  for (const match of textOf(message).matchAll(new RegExp(WRAPPED_TAG, "g"))) {
    const tag = match[1];
    if (tag !== undefined && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * Whether `message` is a turn's report: the call of Think's structured-output tool, or the result
 * the turn returned through it.
 */
export function isReportMessage(message: SessionMessage): boolean {
  return message.parts.some((part) => isToolPart(part) && toolNameOf(part) === REPORT_TOOL);
}

/**
 * Whether a summary must never carry `message`'s content: wrapped data, or a turn's report. A
 * `load_skill` answer wraps `<skill name="…">`, but it sits in a tool part's output, which
 * `wrappedTags()` does not read, so it never marks its message protected: `renderMessage()`
 * replaces that output and keeps the message's other tool calls.
 */
export function isProtectedMessage(message: SessionMessage): boolean {
  return isReportMessage(message) || wrappedTags(message).length > 0;
}

/** Whether `message` is a compaction overlay rather than something the conversation said. */
export function isCompactionMessage(message: SessionMessage): boolean {
  return message.id.startsWith(COMPACTION_PREFIX);
}

/**
 * A message's approximate size in tokens, four characters to the token: enough to keep the newest
 * messages within the budget compaction reserves for them. Only `summarizeRange()` uses it, so
 * an estimate that is off by a little costs a little context, never correctness.
 */
export function estimateTokens(message: SessionMessage): number {
  let chars = textOf(message).length;
  for (const part of message.parts) {
    if (!isToolPart(part)) continue;
    if (part.input !== undefined) chars += JSON.stringify(part.input).length;
    if (part.output !== undefined) chars += JSON.stringify(part.output).length;
  }
  return Math.ceil(chars / 4);
}

/**
 * The messages a compaction summarizes, as `start` (inclusive) and `end` (exclusive), or null when
 * there is nothing to summarize.
 *
 * The newest `KEEP_RECENT_MESSAGES` stay, and so does everything within `keepRecentTokens` of the
 * end; the turn's own prompt is the newest user message, and it stays whatever the budget, since
 * the turn that re-runs reads it verbatim. Everything older than that is summarized, wrapped data
 * and reports included: their content is what `summaryPrompt()` keeps out of the summary, not
 * their place in the conversation.
 */
export function summarizeRange(
  messages: readonly SessionMessage[],
  keepRecentTokens: number = DEFAULT_KEEP_RECENT_TOKENS,
): { start: number; end: number } | null {
  const length = messages.length;
  // The newest messages the token budget holds, and never fewer than `KEEP_RECENT_MESSAGES`.
  let cut = length;
  let tokens = 0;
  for (let index = length - 1; index >= 0; index--) {
    tokens += estimateTokens(messages[index] as SessionMessage);
    if (tokens > keepRecentTokens) break;
    cut = index;
  }
  cut = Math.min(cut, Math.max(0, length - KEEP_RECENT_MESSAGES));
  // The turn's own prompt: the newest user message, which the re-run turn reads as it is.
  let prompt = length;
  for (let index = length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") {
      prompt = index;
      break;
    }
  }
  const end = Math.min(cut, prompt);
  // An overlay at the start is a summary the next one updates, not text to summarize again.
  let start = 0;
  while (start < end && isCompactionMessage(messages[start] as SessionMessage)) start++;
  return end > start ? { start, end } : null;
}

/** A tool's output without the repository's guides the factory added to it (`GUIDES_FIELD`). */
function withoutGuides(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !(GUIDES_FIELD in output)) return output;
  return Object.fromEntries(Object.entries(output).filter(([field]) => field !== GUIDES_FIELD));
}

/** One message as the summarize prompt shows it: its text and tools, or a marker instead. */
function renderMessage(message: SessionMessage): string {
  if (isProtectedMessage(message)) {
    const tags = wrappedTags(message);
    return `[${message.role}]\n${tags.length === 0 ? REPORT_MARKER : WRAPPED_MARKER(tags)}`;
  }
  const lines = [`[${message.role}]`];
  const text = textOf(message).trim();
  if (text !== "") lines.push(text);
  for (const part of message.parts) {
    if (!isToolPart(part)) continue;
    const name = toolNameOf(part);
    lines.push(`[Tool: ${name}]`);
    if (part.input !== undefined) {
      lines.push(`Input: ${JSON.stringify(part.input).slice(0, TOOL_TEXT_CHARS)}`);
    }
    // A loaded skill's body is long and the next turn can load it again: only the note is kept,
    // and only this part's output goes, not the message's other tool calls.
    if (name === LOAD_SKILL_TOOL.name) {
      lines.push(`Output: ${skillMarker(loadedSkillName(part))}`);
      continue;
    }
    if (part.output !== undefined) {
      // The repository's guides come again when the next turn opens a file they cover, so the
      // summary names them and holds none of their text.
      const output = withoutGuides(part.output);
      lines.push(`Output: ${JSON.stringify(output).slice(0, TOOL_TEXT_CHARS)}`);
      const guides = guidePathsIn(part.output);
      if (guides.length > 0) lines.push(`[repository guides omitted: ${guides.join(", ")}]`);
    }
  }
  return lines.join("\n");
}

/**
 * The prompt that asks the model for the summary of `messages`, or of `previous` and what came
 * after it. Wrapped data and reports are markers, so the summary cannot repeat them.
 */
export function summaryPrompt(
  messages: readonly SessionMessage[],
  previous: string | null = null,
): string {
  const conversation = messages.map(renderMessage).join("\n\n---\n\n");
  return [
    previous === null
      ? "Summarize this conversation so that a later turn can carry on from it without reading it."
      : "Update this conversation's summary. The previous summary is below, followed by the turns since it; keep what still holds and add what is new.",
    "",
    "The factory removed two kinds of content before you see this, marked [wrapped data omitted: <tag>] and [report omitted]: text a person wrote outside the factory, and what a turn reported to it. Never guess at, reconstruct or paraphrase what they said; say only that such a message was there when it matters to the work.",
    "",
    "A skill the conversation loaded is shown as a note that it was loaded, with none of its text: the next turn can call `load_skill` again for any skill its prompt lists, so say which skills were read and nothing of what they said.",
    "",
    ...(previous === null ? [] : ["PREVIOUS SUMMARY:", previous, "", "TURNS SINCE IT:"]),
    "CONVERSATION TO SUMMARIZE:",
    conversation,
    "",
    "Use this structure:",
    "",
    "## Topic",
    "[What the conversation is about]",
    "",
    "## Key Points",
    "[Decisions and conclusions, and what was learned about the code]",
    "",
    "## Current State",
    "[What has been done, and what is in progress]",
    "",
    "## Open Items",
    "[What is left to do]",
    "",
    "Be factual: only what the conversation says. Do not invent file paths, commands or details that were not mentioned. Write only the summary body.",
  ].join("\n");
}

/** What a compaction summarizes: the messages, and the summary it updates when there is one. */
function select(
  messages: readonly SessionMessage[],
  keepRecentTokens: number,
): { range: { start: number; end: number }; previous: string | null } | null {
  const range = summarizeRange(messages, keepRecentTokens);
  if (range === null) return null;
  let previous: string | null = null;
  for (let index = range.start - 1; index >= 0; index--) {
    const message = messages[index] as SessionMessage;
    if (!isCompactionMessage(message)) continue;
    previous = textOf(message);
    break;
  }
  return { range, previous };
}

/**
 * The compaction function `SandboxAgent.configureSession()` registers: Think's
 * `ThinkSession.onCompaction()`, which `contextOverflow.reactive` calls when a turn overflows the
 * model's context window. It returns the overlay to store, or null when the conversation has
 * nothing to summarize, which surfaces the overflow as it is rather than looping.
 */
export function createCompaction(options: {
  /** Calls the model to summarize; receives the prompt, returns its text. */
  summarize: (prompt: string) => Promise<string>;
  /** The tokens the newest messages may keep; see `summarizeRange()`. */
  keepRecentTokens?: number;
}): CompactionFunction {
  return async (messages) => {
    const chosen = select(messages, options.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS);
    if (chosen === null) return null;
    const { start, end } = chosen.range;
    const summary = await options.summarize(
      summaryPrompt(messages.slice(start, end), chosen.previous),
    );
    if (summary.trim() === "") return null;
    return {
      fromMessageId: (messages[start] as SessionMessage).id,
      toMessageId: (messages[end - 1] as SessionMessage).id,
      summary,
    };
  };
}
