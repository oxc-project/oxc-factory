import { createFileRoute } from "@tanstack/react-router";
import { runResponse } from "../../../../../server/api.ts";

export const Route = createFileRoute("/api/agents/$agent/runs/$runId")({
  server: {
    handlers: {
      GET: ({ request, params }) => runResponse(request, params.agent, params.runId),
    },
  },
});
