import { describe, expect, it } from "vite-plus/test";
import { FACTORY_LABELS } from "./labels.ts";
import * as planWebhook from "./plan/webhook.ts";
import * as rebaseWebhook from "./rebase/webhook.ts";
import * as reviewWebhook from "./review/webhook.ts";
import * as triageLabels from "./triage/labels.ts";
import * as triageWebhook from "./triage/webhook.ts";

/** Every label name the route and label modules export (`*_LABEL`, `*_LABELS`). */
function exportedLabels(): string[] {
  const names: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") names.push(value);
    else if (typeof value === "object" && value !== null) {
      const name = (value as { name?: unknown }).name;
      if (typeof name === "string") names.push(name);
      else for (const item of Object.values(value)) add(item);
    }
  };
  const modules: Record<string, unknown>[] = [
    planWebhook,
    rebaseWebhook,
    reviewWebhook,
    triageLabels,
    triageWebhook,
  ];
  for (const module of modules) {
    for (const [key, value] of Object.entries(module)) if (/_LABELS?$/.test(key)) add(value);
  }
  return [...new Set(names)];
}

describe("FACTORY_LABELS", () => {
  it("has every label the factory routes on or sets, so each exists before anyone adds it", () => {
    const known = FACTORY_LABELS.map((label) => label.name);
    const missing = exportedLabels().filter((name) => !known.includes(name));
    expect(missing).toEqual([]);
    expect(known).toEqual(expect.arrayContaining(["merge: run", "triage: skip", "plan: run"]));
  });

  it("names each label once, in the lower case the routes compare with, with a color", () => {
    const names = FACTORY_LABELS.map((label) => label.name);
    expect(new Set(names).size).toBe(names.length);
    for (const label of FACTORY_LABELS) {
      expect(label.name).toBe(label.name.trim().toLowerCase());
      expect(label.color).toMatch(/^[0-9a-f]{6}$/);
      expect(label.description.length).toBeLessThanOrEqual(100);
    }
  });
});
