/**
 * One agent turn whose report the factory checks, with the two endings a further turn can fix,
 * asked for again in the same conversation instead of ending the run.
 *
 * A turn that ends with a report the output schema refuses (`ThinkPromptValidationError`, whose
 * `cause` is the Zod error), or with no report at all (`ThinkPromptError` whose submission the
 * agent recorded as `TurnFailure` `no-output`), used to end the whole run: every failed triage
 * run lately ended that way, and a failed triage or plan waited for a person to start it over.
 * Now the phase asks once more, at most `REPORT_ASKS` times, and each ask is a turn of its own
 * through `promptTurn()` with `ASK_TIMEOUT` of its own. The ask's prompt names the failing fields
 * the schema itself declares (`readSchemaIssues()`, `renderSchemaIssues()`), never a value from the
 * report, and the warning logged beside it names the same fields.
 *
 * The phase's counter is a plain object the caller creates once per phase (`ReportAsks`), so a
 * fix turn's asks count toward the same two as its base turn's; a replay rebuilds it, which is
 * why the names it builds are deterministic. An ask is named `<name>-ask-<n>`, where `<name>` is
 * the name the caller passed, never an ask's own, and `<n>` is the phase's count: if `plan` used
 * one ask, `fix-plan`'s first is `fix-plan-ask-2`.
 *
 * The steps, since code outside a step runs again on every replay:
 *
 * - the warning is logged inside `<turn>-invalid`, the step whose value is the rendered fields the
 *   ask's prompt shows, and `turnFailure()` is read inside `<turn>-ended`, as the build's `#turn()`
 *   does; `<turn>` is the turn that just ended, an ask's own name included. A record that cannot
 *   be read is not `no-output`: the turn's error is rethrown;
 * - an ask's own turn runs through `promptTurn()`, which names its steps `<name>-ask-<n>-…`.
 *
 * A before-ask hook (`BeforeAsk`) runs before each ask and stops it: review's lost-sandbox check
 * is true then, and a lost workspace makes no ask worth its turn, so the turn's own error is
 * rethrown as it came. When both asks are spent, the last error is rethrown as it came too, and
 * the run fails as it did before. Only those two endings are asked again: a cancelled turn, a
 * timeout, a model error or anything else is rethrown untouched.
 */
import type { ThinkPromptOptions, ThinkWorkflowStep } from "@cloudflare/think/workflows";
import type { z, ZodObject } from "zod";
import { log } from "./log.ts";
import { readSchemaIssues, renderSchemaIssues, SCHEMA_ISSUES_NAMED } from "./schema-issues.ts";
import type { TurnFailure } from "./turn-error.ts";
import { promptTurn, type TurnPromptAgent } from "./turn-prompt.ts";

/** How many times a phase asks for its report again: a fix turn's asks count toward the same two. */
export const REPORT_ASKS = 2;

/** An ask's own limit: long enough to finish what is left and send the whole report again. */
export const ASK_TIMEOUT = "20 minutes";

/** The agent methods the helper calls: `promptTurn()`'s cancel, and the record it reads back. */
export interface ReportAgainAgent extends TurnPromptAgent {
  turnFailure(submissionId: string): Promise<TurnFailure | null>;
}

/**
 * How many asks a phase has spent. The caller creates one per phase and passes it to every turn
 * of that phase; a replay rebuilds it, since code outside a step runs again.
 */
export interface ReportAsks {
  asked: number;
}

/**
 * Runs before each ask: true stops it, and the turn's own error is rethrown as it came (review's
 * lost-sandbox check). A caller with no check of its own passes none.
 */
export type BeforeAsk = () => boolean | Promise<boolean>;

/** The hook a caller with no check of its own gets: it never stops an ask. */
const noStop: BeforeAsk = () => false;

/** The name Think gives the error a prompt throws when the output fails its schema. */
const VALIDATION_ERROR = "ThinkPromptValidationError";

/** The name Think gives the error a prompt throws when the turn ended without a report. */
const PROMPT_ERROR = "ThinkPromptError";

/** Why a turn is asked again: its report did not match the schema, or it sent none. */
type AskReason =
  /** The schema's failing fields, rendered: what the ask's prompt and the warning show. */
  | { kind: "invalid"; fields: string }
  /** The turn ended without calling the report tool. */
  | { kind: "no-output" };

/**
 * One agent turn, `step.prompt` step `name`, through `promptTurn()`, asked again in the same
 * conversation when its report does not match `options.output` or it sent none: its report. The
 * `runId` is the run the warning is logged for, which is what puts it on the run's page. The
 * phase's `asks` counter bounds the asks, `beforeAsk` may stop one, and any other ending, or a
 * failure with both asks spent, is rethrown as it came.
 */
export async function promptReportAgain<Schema extends ZodObject>(
  step: ThinkWorkflowStep,
  agent: ReportAgainAgent,
  runId: string,
  name: string,
  options: ThinkPromptOptions<Schema>,
  asks: ReportAsks,
  beforeAsk: BeforeAsk = noStop,
): Promise<z.infer<Schema>> {
  let turn = name;
  let prompt = options.prompt;
  for (;;) {
    let error: unknown;
    try {
      return await promptTurn(step, agent, turn, {
        ...options,
        prompt,
        // An ask is a turn of its own, with its own limit; the base turn keeps the caller's.
        timeout: turn === name ? options.timeout : ASK_TIMEOUT,
      });
    } catch (caught) {
      error = caught;
    }
    const reason = await askReason(step, agent, runId, turn, error, options.output);
    if (reason === null) throw error;
    // Both asks spent, or the hook says an ask is pointless (a lost sandbox): the error stands.
    if (asks.asked >= REPORT_ASKS || (await beforeAsk())) throw error;
    asks.asked += 1;
    turn = `${name}-ask-${asks.asked}`;
    prompt = askPrompt(reason);
  }
}

/**
 * Why the turn `turn` is asked again, read from its error: `AskReason` when it is one of the two
 * endings a further turn can fix, null for any other. The schema's failing fields are read and
 * logged inside the step `<turn>-invalid`, and the agent's record inside `<turn>-ended`.
 */
async function askReason(
  step: ThinkWorkflowStep,
  agent: ReportAgainAgent,
  runId: string,
  turn: string,
  error: unknown,
  schema: ZodObject,
): Promise<AskReason | null> {
  const { name, submissionId, cause } = (error ?? {}) as {
    name?: unknown;
    submissionId?: unknown;
    cause?: unknown;
  };
  if (name === VALIDATION_ERROR) {
    // In a step: a replay logs the warning once, and reads the same fields it showed.
    const fields = await step.do(`${turn}-invalid`, async () => {
      const issues = readSchemaIssues(cause, schema, SCHEMA_ISSUES_NAMED);
      const rendered = renderSchemaIssues(issues);
      log("report-invalid", { runId, step: turn, fields: rendered, unnamed: issues.more }, "warn");
      return rendered;
    });
    return { kind: "invalid", fields };
  }
  if (name !== PROMPT_ERROR || typeof submissionId !== "string") return null;
  // A record that cannot be read is not `no-output`: the prompt's own error is thrown.
  const noOutput = await step.do(`${turn}-ended`, async () => {
    const failure = await agent.turnFailure(submissionId).catch(() => null);
    return failure?.kind === "no-output";
  });
  return noOutput ? { kind: "no-output" } : null;
}

/**
 * What an ask's prompt says: the schema's failing fields, as the warning named them, and the whole
 * report asked for again; or, for a turn that sent none, that it should finish what is left and
 * then report.
 */
function askPrompt(reason: AskReason): string {
  if (reason.kind === "no-output") {
    return [
      "You ended the turn without sending your report.",
      "Finish what is left of the work, then send the whole report with the report tool.",
    ].join("\n");
  }
  const fields =
    reason.fields === ""
      ? "The schema refused the report as a whole."
      : `These fields were wrong:\n${reason.fields}`;
  return [
    "Your report did not match the schema the factory reads, so it was refused and is not kept.",
    fields,
    "Send the whole report again with the report tool: every field the schema asks for, not only these.",
  ].join("\n");
}
