/**
 * A board link that names no repository, as the factory wrote them before the website served
 * several: it lands on the first repository the factory plans. The board page itself is
 * `/plans/$owner/$name/$issue`, where `board.json`'s `repo` must match the route's repository.
 */
import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { defaultPlanRepo, parseIssue } from "../../plan-board.ts";

export const Route = createFileRoute("/plans/$issue")({
  beforeLoad: ({ params }) => {
    const issue = parseIssue(params.issue);
    if (issue === null) throw notFound();
    throw redirect({
      to: "/plans/$owner/$name/$issue",
      params: { ...defaultPlanRepo(), issue: String(issue) },
      replace: true,
    });
  },
});
