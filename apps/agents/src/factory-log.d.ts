/** What this app uses of `apps/factory/src/log.ts`, for the type checker only. */
export type Level = "info" | "warn" | "error";

export type LogSink = (entry: Record<string, unknown>, level: Level, time: number) => void;

export declare function setLogSink(next: LogSink | undefined): void;
