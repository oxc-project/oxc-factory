/** Containers that run nothing: each command gets the answer a test wrote, or success. */
interface Answer {
  code?: number;
  out?: string;
}
type Reply = Answer | (() => Answer | Promise<Answer>);
type Rule = [match: RegExp, answer: Reply];

export class FakeSandbox {
  readonly commands: { run: string; line: string; env: Record<string, string>; stdin: string }[] =
    [];
  readonly starts: { run: string; options: ContainerStartupOptions }[] = [];
  readonly #running = new Set<string>();
  /** Later rules win, so a test can override a default. */
  readonly #rules: Rule[] = [];

  on(match: RegExp, answer: Reply): this {
    this.#rules.unshift([match, answer]);
    return this;
  }

  ran(match: RegExp, agent = ""): string[] {
    return this.commands
      .filter((c) => c.run.startsWith(agent) && match.test(c.line))
      .map((c) => c.line);
  }

  container(run: string) {
    const running = this.#running;
    return {
      get running() {
        return running.has(run);
      },
      start: (options: ContainerStartupOptions) => {
        running.add(run);
        this.starts.push({ run, options });
      },
      destroy: async () => void running.delete(run),
      setInactivityTimeout: async () => {},
      interceptOutboundHttp: async () => {},
      interceptOutboundHttps: async () => {},
      snapshotContainer: async () => ({ id: `snapshot-of-${run}`, size: 1 }),
      exec: async (argv: string[], options: ContainerExecOptions) => {
        // Behind `timeout --kill-after=5 N`.
        const line = argv.slice(3).join(" ");
        const stdin =
          options.stdin instanceof ReadableStream ? await new Response(options.stdin).text() : "";
        this.commands.push({ run, line, env: options.env ?? {}, stdin });
        const rule = this.#rules.find(([match]) => match.test(line))?.[1] ?? {};
        const { code = 0, out = "" } = typeof rule === "function" ? await rule() : rule;
        return {
          output: async () => ({
            exitCode: code,
            stdout: new TextEncoder().encode(out).buffer,
            stderr: new ArrayBuffer(0),
          }),
        };
      },
    };
  }
}
