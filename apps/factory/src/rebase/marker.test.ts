import { describe, expect, it } from "vite-plus/test";
import {
  isFactoryRebase,
  parseRebaseTrailer,
  REBASE_TRAILER,
  rebaseTrailer,
  withRebaseTrailer,
  type RebaseRecord,
} from "./marker.ts";

const RUN = "rebase-43-7d2f0a";
const OTHER_RUN = "rebase-44-0c1d2e";
const HEAD = "8c79f1f232351812ea917f1f38fd8b9508dba0af";
const OTHER_HEAD = "0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f";
const HEAD_MESSAGE = "Fix the rebase";

describe("rebase trailer", () => {
  it("is one line naming the run, and reads back from the message it ends", () => {
    expect(REBASE_TRAILER).toBe("Factory-Rebase");
    expect(rebaseTrailer(RUN)).toBe(`Factory-Rebase: ${RUN}`);
    expect(() => rebaseTrailer("two words")).toThrow(/one word/);
    expect(() => rebaseTrailer("")).toThrow(/one word/);
    const marked = withRebaseTrailer(`${HEAD_MESSAGE}\n\nIts body.`, RUN);
    expect(marked).toBe(`${HEAD_MESSAGE}\n\nIts body.\n\nFactory-Rebase: ${RUN}\n`);
    expect(parseRebaseTrailer(marked)).toBe(RUN);
  });

  it("joins the trailer block the message already ends with", () => {
    const trailers = `${HEAD_MESSAGE}\n\nCo-authored-by: A <a@example.com>`;
    const marked = withRebaseTrailer(trailers, RUN);
    expect(marked).toBe(
      `${HEAD_MESSAGE}\n\nCo-authored-by: A <a@example.com>\nFactory-Rebase: ${RUN}\n`,
    );
    expect(parseRebaseTrailer(marked)).toBe(RUN);
    // Trailing blank lines go, so the trailer line ends the block.
    expect(withRebaseTrailer(`${HEAD_MESSAGE}\n\n`, RUN)).toBe(
      `${HEAD_MESSAGE}\n\nFactory-Rebase: ${RUN}\n`,
    );
  });

  it("reads the last of two trailers, so one the message carried survives the rebase", () => {
    const carried = `${HEAD_MESSAGE}\n\nFactory-Rebase: ${OTHER_RUN}\n`;
    const marked = withRebaseTrailer(carried, RUN);
    expect(marked).toBe(
      `${HEAD_MESSAGE}\n\nFactory-Rebase: ${OTHER_RUN}\nFactory-Rebase: ${RUN}\n`,
    );
    expect(parseRebaseTrailer(marked)).toBe(RUN);
  });

  it("counts a trailer line only, so prose that mentions it never counts", () => {
    // Mentioned in a body paragraph, not the trailer block.
    expect(parseRebaseTrailer(`Fix\n\nThe Factory-Rebase: ${RUN} line is prose here.`)).toBeNull();
    // A paragraph needs something above it before it is a trailer block.
    expect(parseRebaseTrailer(`Factory-Rebase: ${RUN}\n`)).toBeNull();
    expect(parseRebaseTrailer(rebaseTrailer(RUN))).toBeNull();
    // The last paragraph is prose with the token in it, not a block of trailers.
    expect(
      parseRebaseTrailer(`Fix\n\nThe trailer\n${rebaseTrailer(RUN)}\nends this prose`),
    ).toBeNull();
    // A value of more than one word is not a run id.
    expect(parseRebaseTrailer(`Fix\n\nFactory-Rebase: ${RUN} and more\n`)).toBeNull();
    // A value continued onto the next line is not one either.
    expect(parseRebaseTrailer(`Fix\n\nFactory-Rebase: ${RUN}\n  continued\n`)).toBeNull();
    expect(parseRebaseTrailer(`${HEAD_MESSAGE}\n\nNo trailer at all\n`)).toBeNull();
  });
});

describe("factory rebase record match", () => {
  const marked = withRebaseTrailer(HEAD_MESSAGE, RUN);
  const record = (head: string, runId: string): RebaseRecord => ({ head, runId });

  it("accepts a head whose trailer names the run recorded for exactly it", () => {
    expect(isFactoryRebase(marked, HEAD, [record(HEAD, RUN)])).toBe(true);
    expect(isFactoryRebase(marked, HEAD, [record(OTHER_HEAD, OTHER_RUN), record(HEAD, RUN)])).toBe(
      true,
    );
  });

  it("does not trust a trailer without the factory's record confirming it", () => {
    // No record at all: a person's commit that carries the trailer.
    expect(isFactoryRebase(marked, HEAD, [])).toBe(false);
    // The trailer names another run than the one recorded for this head.
    expect(isFactoryRebase(marked, HEAD, [record(HEAD, OTHER_RUN)])).toBe(false);
    // The record is for another head.
    expect(isFactoryRebase(marked, HEAD, [record(OTHER_HEAD, RUN)])).toBe(false);
    // No trailer, record or none.
    expect(isFactoryRebase(HEAD_MESSAGE, HEAD, [record(HEAD, RUN)])).toBe(false);
    expect(isFactoryRebase(HEAD_MESSAGE, HEAD, [])).toBe(false);
    // Prose that mentions the trailer.
    expect(
      isFactoryRebase(`Fix\n\nThe Factory-Rebase: ${RUN} line is prose.`, HEAD, [
        record(HEAD, RUN),
      ]),
    ).toBe(false);
  });
});
