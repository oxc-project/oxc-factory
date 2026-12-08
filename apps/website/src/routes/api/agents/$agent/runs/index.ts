import { createFileRoute } from "@tanstack/react-router";
import { runsResponse } from "../../../../../server/api.ts";

export const Route = createFileRoute("/api/agents/$agent/runs/")({
  server: {
    handlers: {
      GET: ({ request, params }) => runsResponse(request, params.agent),
    },
  },
});
