import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_CONFIG } from "../environment.ts";
import {
  MAX_AREA_LABELS,
  MAX_CLASSIFICATION_LABELS,
  NO_LABEL_RULES,
  keptState,
  labelFamily,
  labelRules,
  selectClassificationLabels,
} from "./labels.ts";

/** oxc's label families: `- P` priorities and `A-` areas. */
const OXC = { priorityPrefix: "- P", areaPrefix: "A-" };
const REPO = [
  "- P1 critical",
  "- P2 high",
  "- P3 low",
  "A-linter",
  "A-parser",
  "A-minifier",
  "A-codegen",
  "C-bug",
  "good first issue",
  "triage: confirmed",
  "plan: run",
  "factory: self-filed",
];

describe("labelRules", () => {
  it("reads the config's prefixes, and none from a repository that sets none", () => {
    expect(labelRules({ priority_prefix: "- P", area_prefix: "A-" })).toEqual(OXC);
    expect(labelRules(DEFAULT_CONFIG.labels)).toEqual(NO_LABEL_RULES);
  });
});

describe("labelFamily", () => {
  it("sorts a label by the repository's prefixes, whatever its case", () => {
    expect(labelFamily("- P2 high", OXC)).toBe("priority");
    expect(labelFamily("a-Linter", OXC)).toBe("area");
    expect(labelFamily("C-bug", OXC)).toBe("other");
    // Without a prefix there is no family.
    expect(labelFamily("- P2 high", NO_LABEL_RULES)).toBe("other");
    expect(labelFamily("A-linter", { priorityPrefix: "- P", areaPrefix: null })).toBe("other");
  });
});

describe("selectClassificationLabels with the repository's prefixes", () => {
  it("applies one priority label, the first the model chose", () => {
    expect(
      selectClassificationLabels(["- P2 high", "C-bug", "- P1 critical"], REPO, { rules: OXC }),
    ).toEqual(["- P2 high", "C-bug"]);
  });

  it("adds no priority label to an issue that has one already", () => {
    expect(
      selectClassificationLabels(["- P2 high", "C-bug"], REPO, {
        rules: OXC,
        current: ["- p3 LOW", "triage: in progress"],
      }),
    ).toEqual(["C-bug"]);
  });

  it(`applies at most ${MAX_AREA_LABELS} area labels, beside the other labels' cap`, () => {
    const areas = ["A-linter", "A-parser", "A-minifier", "A-codegen"];
    expect(
      selectClassificationLabels([...areas, "C-bug", "good first issue"], REPO, { rules: OXC }),
    ).toEqual(["A-linter", "A-parser", "A-minifier", "C-bug", "good first issue"]);
    // The areas do not take the other labels' places.
    const others = Array.from({ length: MAX_CLASSIFICATION_LABELS + 1 }, (_, i) => `l${i}`);
    expect(
      selectClassificationLabels(["A-linter", ...others], ["A-linter", ...others], { rules: OXC }),
    ).toEqual(["A-linter", ...others.slice(0, MAX_CLASSIFICATION_LABELS)]);
  });

  it("validates both families against the labels the repository already has", () => {
    expect(
      selectClassificationLabels(["- P0 made up", "A-made-up", "a-PARSER"], REPO, { rules: OXC }),
    ).toEqual(["A-parser"]);
  });

  it("never applies the factory's labels, whatever their prefix", () => {
    const rules = { priorityPrefix: "triage:", areaPrefix: "plan:" };
    expect(
      selectClassificationLabels(
        ["triage: confirmed", "plan: run", "factory: self-filed", "C-bug"],
        REPO,
        { rules },
      ),
    ).toEqual(["C-bug"]);
  });

  it("keeps today's rules for a repository without the keys", () => {
    // Priorities and areas are classification labels like any other, under one cap.
    const requested = ["- P2 high", "- P1 critical", "A-linter", "A-parser", "A-minifier", "C-bug"];
    expect(selectClassificationLabels(requested, REPO)).toEqual(
      requested.slice(0, MAX_CLASSIFICATION_LABELS),
    );
    expect(selectClassificationLabels(requested, REPO, { rules: NO_LABEL_RULES })).toEqual(
      selectClassificationLabels(requested, REPO),
    );
  });
});

describe("keptState", () => {
  it("names the state an earlier run left, which a comment that changes nothing keeps", () => {
    expect(keptState(["bug", "Triage: Confirmed"])).toBe("confirmed");
    expect(keptState(["triage: needs info"])).toBe("needsInfo");
    expect(keptState(["triage: skip", "triage: done"])).toBe("done");
  });

  it("keeps nothing for an issue never triaged, in progress or failed", () => {
    expect(keptState(["bug"])).toBeNull();
    expect(keptState(["triage: in progress"])).toBeNull();
    expect(keptState(["triage: failed"])).toBeNull();
  });
});
