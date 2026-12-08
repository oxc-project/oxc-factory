import { notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { findAgent } from "../agents.ts";
import { readRun, readRuns } from "./run-data.ts";

function agentOrNotFound(id: string) {
  const agent = findAgent(id);
  if (!agent) throw notFound();
  return agent;
}

export const listRuns = createServerFn({ method: "GET" })
  .validator((data: { agent: string }) => data)
  .handler(({ data }) => readRuns(agentOrNotFound(data.agent).workflow));

export const getRun = createServerFn({ method: "GET" })
  .validator((data: { agent: string; runId: string }) => data)
  .handler(({ data }) => readRun(agentOrNotFound(data.agent).workflow, data.runId));
