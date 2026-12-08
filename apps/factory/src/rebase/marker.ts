/**
 * How the factory records that it rewrote a head: a trailer on the head commit it recreated.
 *
 * A rebase run recreates the rebased commits through the Git Data API (`src/rebase/commits.ts`)
 * and ends the head commit's message with a trailer naming the run: `Factory-Rebase: <run id>`.
 *
 * Neither the line nor the committer proves anything on its own. The line is anyone's to write
 * into a commit of their own. The committer looks like it decides, but a commit the Git Data API
 * creates with its author kept shows `GitHub` as the committer, and that same committer line is
 * anyone's to write with plain git, so the factory never reads it. What the trailer does is name
 * the run, and the factory's own record of the rebase decides: a head is the factory's rebase
 * only when its commit message carries the trailer naming the run that is recorded for exactly
 * that head (`isFactoryRebase`).
 */

/** The trailer's token; the value it names is the rebase run's id. */
export const REBASE_TRAILER = "Factory-Rebase";

/**
 * The trailer line naming `runId`, as the recreated head commit's message ends with. A run id
 * is one word (a Workflow instance id is), so the trailer names exactly the run, and
 * `parseRebaseTrailer` can tell it from anything else.
 */
export function rebaseTrailer(runId: string): string {
  if (runId === "" || /\s/.test(runId)) {
    throw new Error(`A rebase run id must be one word, not ${JSON.stringify(runId)}`);
  }
  return `${REBASE_TRAILER}: ${runId}`;
}

/** A git trailer line: `<Token>: value`, the token holding no whitespace and no colon. */
const TRAILER = /^[^\s:]+:( .*)?$/;
/** A line continuing the trailer above it. */
const CONTINUATION = /^\s/;
/** The trailer line this module reads. `REBASE_TRAILER` has no regexp metacharacters in it. */
const REBASE_TRAILER_LINE = new RegExp(`^${REBASE_TRAILER}: (\\S+)$`);

/**
 * The message's trailer block: its last paragraph, when that paragraph is all trailers and
 * their continuations and holds at least one trailer, and something stands above it (git reads
 * no trailer block out of a one-paragraph message, whose paragraph is its subject). Without all
 * that there is none, so prose that mentions the trailer never forms one.
 */
function trailerBlock(message: string): string[] {
  const lines = message.split("\n");
  while (lines.at(-1)?.trim() === "") lines.pop();
  let start = lines.length;
  while (start > 0 && lines[start - 1] !== "") start--;
  const block = lines.slice(start);
  if (start === 0 || !block.some((line) => TRAILER.test(line))) return [];
  return block.every((line) => TRAILER.test(line) || CONTINUATION.test(line)) ? block : [];
}

/**
 * `message` as the recreated head commit's message: the trailer line naming `runId` at its
 * end. The trailer joins the trailer block the message already ends with, so trailers already
 * there (a `Co-authored-by`, say) stay in one block; without one, it starts a block of its own.
 */
export function withRebaseTrailer(message: string, runId: string): string {
  const body = message.replace(/\s+$/, "");
  const trailer = rebaseTrailer(runId);
  return trailerBlock(body).length > 0 ? `${body}\n${trailer}\n` : `${body}\n\n${trailer}\n`;
}

/**
 * The run id the trailer in `message` names, or null when it has none. Only a trailer line
 * counts: prose that mentions `Factory-Rebase` is never one, and a value of more than one
 * word, or one continued onto the next line, is not a run id. The last such trailer wins, so a
 * message that already carried one still reads as the run that rewrote it.
 */
export function parseRebaseTrailer(message: string): string | null {
  const block = trailerBlock(message);
  let runId: string | null = null;
  for (let i = 0; i < block.length; i++) {
    const found = REBASE_TRAILER_LINE.exec(block[i]!);
    if (found && (i + 1 >= block.length || !CONTINUATION.test(block[i + 1]!))) {
      runId = found[1]!;
    }
  }
  return runId;
}

/** The factory's record of a rebase it ran: the head it moved the branch to, and the run. */
export interface RebaseRecord {
  /** The rebased head the run moved the pull request's branch to. */
  head: string;
  /** The run that rebased it, which the head commit's trailer names. */
  runId: string;
}

/**
 * Whether the commit at `head`, whose message is `message`, is one the factory's own rebase
 * wrote, given the factory's `records` of its rebases. Only a trailer naming the run recorded
 * for exactly this head counts: a trailer no record confirms is not the factory's, nor one
 * naming another run, nor a trailer for a record of another head, nor a message that only
 * mentions the trailer in prose. The committer is never read; see this module's head comment.
 */
export function isFactoryRebase(
  message: string,
  head: string,
  records: readonly RebaseRecord[],
): boolean {
  const runId = parseRebaseTrailer(message);
  return runId !== null && records.some((record) => record.head === head && record.runId === runId);
}
