import { describe, expect, it } from "vite-plus/test";
import { MAX_RECORD_ENTRIES } from "./limits.ts";
import { appendRecord, parseRecord, recordEntryOf, type CaptainRecordEntry } from "./record.ts";

function entry(overrides: Partial<CaptainRecordEntry> = {}): CaptainRecordEntry {
  return {
    comment: 900,
    at: "2026-12-11T10:00:00.000Z",
    author: "alice",
    request: "is #7 solved?",
    findings: ["#12 fixed it at abc1234"],
    actions: [],
    reply: "https://github.com/oxc-project/oxc-factory/issues/7#issuecomment-1",
    ...overrides,
  };
}

describe("parseRecord", () => {
  it("reads back the record the factory stored", () => {
    expect(parseRecord([entry()])).toEqual([entry()]);
  });

  it("is empty for a value that is not a record, so a bad value costs only the follow-up", () => {
    expect(parseRecord(undefined)).toEqual([]);
    expect(parseRecord("nonsense")).toEqual([]);
    expect(parseRecord({ comment: 900 })).toEqual([]);
    expect(parseRecord([{ comment: 900 }])).toEqual([]);
  });
});

describe("appendRecord", () => {
  it("keeps the newest entries, dropping the oldest past the cap", () => {
    let entries: CaptainRecordEntry[] = [];
    for (let index = 1; index <= MAX_RECORD_ENTRIES + 2; index++) {
      entries = appendRecord(entries, entry({ comment: index }));
    }
    expect(entries).toHaveLength(MAX_RECORD_ENTRIES);
    expect(entries[0]?.comment).toBe(3);
    expect(entries.at(-1)?.comment).toBe(MAX_RECORD_ENTRIES + 2);
  });

  it("leaves the entries it was given alone", () => {
    const before = [entry()];
    appendRecord(before, entry({ comment: 901 }));
    expect(before).toHaveLength(1);
  });
});

describe("recordEntryOf", () => {
  it("keeps the request's first line, its findings and the reply", () => {
    const recorded = recordEntryOf({
      comment: 900,
      at: "2026-12-11T10:00:00.000Z",
      author: "alice",
      text: "is #7 solved?\n\nand #8 too",
      report: {
        answer: "#12 fixed it.",
        findings: ["  #12   fixed it at abc1234 "],
        needs: undefined,
      },
      reply: "https://github.com/oxc-project/oxc-factory/issues/7#issuecomment-1",
    });
    expect(recorded).toMatchObject({
      comment: 900,
      author: "alice",
      request: "is #7 solved?",
      findings: ["#12 fixed it at abc1234"],
      actions: [],
    });
  });

  it("caps the findings it keeps", () => {
    const recorded = recordEntryOf({
      comment: 900,
      at: "2026-12-11T10:00:00.000Z",
      author: "alice",
      text: "what changed?",
      report: {
        answer: "Several things.",
        findings: ["one", "two", "three", "four", "five", "six"],
        needs: undefined,
      },
      reply: "https://github.com/oxc-project/oxc-factory/issues/7#issuecomment-1",
    });
    expect(recorded.findings).toEqual(["one", "two", "three", "four", "five"]);
  });
});
