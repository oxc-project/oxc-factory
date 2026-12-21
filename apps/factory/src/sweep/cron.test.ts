import { describe, expect, it } from "vite-plus/test";
import { isValidDeliveryId } from "../webhook.ts";
import { cronJobs, SWEEP_CRON, sweepRunId, WEEKLY_CRON } from "./cron.ts";

/** Monday 2026-01-05 02:00 UTC, when both crons fire. */
const MONDAY_TWO = Date.UTC(2026, 0, 5, 2, 0);

describe("the cron dispatch", () => {
  it("starts the sweep from the hourly cron, all day", () => {
    expect(SWEEP_CRON).toBe("0 * * * *");
    expect(cronJobs(SWEEP_CRON)).toEqual(["sweep"]);
    // Every hour, all day: the sweep's cron names no working hours, and no day.
    expect(SWEEP_CRON.split(" ")).toEqual(["0", "*", "*", "*", "*"]);
  });

  it("starts the weekly dependency upgrade (bump-deps) from its Monday cron alone", () => {
    expect(WEEKLY_CRON).toBe("0 2 * * 1");
    expect(cronJobs(WEEKLY_CRON)).toEqual(["weekly"]);
    // The hourly tick never starts the upgrade, whose `weekly` run id names only the day.
    expect(cronJobs(SWEEP_CRON)).not.toContain("weekly");
    expect(cronJobs(WEEKLY_CRON)).not.toContain("sweep");
  });

  it("starts nothing from a cron it does not know", () => {
    expect(cronJobs("*/5 * * * *")).toEqual([]);
    expect(cronJobs("0 2 * * 2")).toEqual([]);
    expect(cronJobs("")).toEqual([]);
  });

  it("reads the cron whatever whitespace surrounds it", () => {
    expect(cronJobs(` ${SWEEP_CRON}\n`)).toEqual(["sweep"]);
  });
});

describe("the sweep's run id", () => {
  it("names the tick's minute, so one tick is one run", () => {
    expect(sweepRunId(MONDAY_TWO)).toBe("sweep-20260105T0200");
    // A re-delivered tick joins the run it already started.
    expect(sweepRunId(MONDAY_TWO)).toBe(sweepRunId(MONDAY_TWO));
    expect(sweepRunId(MONDAY_TWO + 3_600_000)).toBe("sweep-20260105T0300");
    expect(sweepRunId(MONDAY_TWO + 3_600_000)).not.toBe(sweepRunId(MONDAY_TWO));
  });

  it("is a delivery id too, so the release's advances can carry it", () => {
    expect(isValidDeliveryId(sweepRunId(MONDAY_TWO))).toBe(true);
  });
});
