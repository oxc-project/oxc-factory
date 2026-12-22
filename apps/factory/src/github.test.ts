import { describe, expect, it } from "vite-plus/test";
import { ownLogins } from "./app-logins.ts";
import { upsertMarkedComment, type Octokit } from "./github.ts";
import { liveStatus, statusMarker } from "./plan/webhook.ts";

const REPO = { owner: "oxc-project", repo: "oxc-factory" };
const CURRENT = "oxc-factory[bot]";
const FORMER = "oxc-captain[bot]";

/** An Octokit whose issue comments are `comments`, recording each write. */
function mockComments(comments: { id: number; user: { login: string }; body: string }[]) {
  const writes: string[] = [];
  const rest = {
    issues: {
      listComments: async () => ({ data: comments }),
      updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
        writes.push(`update ${comment_id}`);
        const comment = comments.find((one) => one.id === comment_id)!;
        comment.body = body;
        return { data: { html_url: `#${comment_id}` } };
      },
      createComment: async ({ body }: { body: string }) => {
        const id = comments.length + 1;
        writes.push(`create ${id}`);
        comments.push({ id, user: { login: CURRENT }, body });
        return { data: { html_url: `#${id}` } };
      },
    },
  };
  const github = { rest, paginate: async () => comments } as unknown as Octokit;
  return { github, writes };
}

describe("upsertMarkedComment after a switch of Apps", () => {
  const marker = statusMarker(42);

  it("posts the current App's own status comment beside a former App's, never editing it", async () => {
    const comments = [{ id: 1, user: { login: FORMER }, body: `${marker}\nOld board.` }];
    const { github, writes } = mockComments(comments);
    const url = await upsertMarkedComment(github, REPO, 42, CURRENT, marker, `${marker}\nNew.`);
    expect(writes).toEqual(["create 2"]);
    expect(url).toBe("#2");
    expect(comments[0]!.body).toBe(`${marker}\nOld board.`);
    // From then on, the plan reads, and the next run edits, the current App's comment.
    expect(liveStatus(comments, ownLogins(CURRENT, [FORMER]), 42)?.id).toBe(2);
    await upsertMarkedComment(github, REPO, 42, CURRENT, marker, `${marker}\nNewer.`);
    expect(writes).toEqual(["create 2", "update 2"]);
  });
});
