/** What a person can write in a comment. Every command needs write access, checked live. */
import type { ACTIONS } from "./types.ts";

export type Action = (typeof ACTIONS)[number];
export type Command = { action: Exclude<Action, "open-issue"> | "ask"; text: string };

export const COMMANDS: Record<Exclude<Action, "open-issue">, string> = {
  triage: "Triage this issue again",
  approve: "Go ahead with this feature or plan",
  stop: "Stop work on this",
  retry: "Try again after the factory gave up",
  review: "Review this pull request",
  fix: "Change the factory's pull request: `/fix <what>`",
  merge: "Resolve conflicts, review, and merge this commit",
};

/** The command a comment gives, which must start it. A quoted or later mention gives none. */
export function parseCommand(body: string, bot: string): Command | null {
  const text = body.trim();
  const slash = /^\/([a-z]+)(?=\s|$)([^]*)$/.exec(text);
  if (slash && Object.hasOwn(COMMANDS, slash[1]!)) {
    return { action: slash[1] as Command["action"], text: slash[2]!.trim().slice(0, 4000) };
  }
  const mention = `@${bot}`;
  if (text.toLowerCase().startsWith(mention.toLowerCase())) {
    const rest = text.slice(mention.length);
    if (/^(\s|$)/.test(rest) && rest.trim())
      return { action: "ask", text: rest.trim().slice(0, 4000) };
  }
  return null;
}
