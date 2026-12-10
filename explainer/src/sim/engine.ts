import { useCallback, useMemo, useRef, useState } from "react";

export type NodeId = "github" | "relay" | "cron" | "worker" | "agent" | "workflow" | "turn" | "sandbox" | "ai";
export type EdgeId = "event" | "post" | "tick" | "route" | "start" | "prompt" | "tools" | "model" | "report" | "write";
export type Role = "maintainer" | "outsider";
export type StepState = "wait" | "run" | "done" | "skip" | "fail";
export type StepKind = "agent" | "write" | "check";

export interface BoardTask {
  id: string;
  title: string;
  area: string;
  deps: string[];
  state: string;
  pr?: number;
}

export interface Question {
  text: string;
  options: { key: string; text: string; recommended?: boolean }[];
  picked?: string;
}

export type Item =
  | { t: "post"; who: string; bot?: boolean; body: string }
  | { t: "event"; who: string; text: string }
  | { t: "review"; verdict: "approve" | "changes" | "comment"; body: string }
  | { t: "status"; questions?: Question[]; tasks?: BoardTask[]; note: string };

export interface Thread {
  id: string;
  kind: "issue" | "pr";
  num: number;
  title: string;
  author: string;
  branch?: string;
  labels: string[];
  state: "open" | "closed" | "merged";
  items: Item[];
}

export interface Run {
  id: string;
  agent: string;
  title: string;
  steps: { name: string; kind: StepKind; state: StepState }[];
  log: { kind: "cmd" | "out" | "model" | "factory" | "deny"; text: string }[];
  state: "running" | "done" | "failed";
}

export interface Action {
  id: string;
  label: string;
  thread?: string;
  /** Needs write access on GitHub itself (labels, merging). */
  gh?: boolean;
  go: () => Promise<void>;
}

export interface Packet {
  id: number;
  edge: EdgeId;
  t0: number;
  dur: number;
  deny?: boolean;
}

export interface SimState {
  role: Role;
  narration: string;
  threads: Thread[];
  focus: string | null;
  runs: Run[];
  runFocus: string | null;
  actions: Action[];
  busy: boolean;
  lit: NodeId[];
  edges: EdgeId[];
  hot: NodeId[];
  deny: NodeId | null;
  packets: Packet[];
  done: boolean;
}

const EMPTY: Omit<SimState, "role"> = {
  narration: "",
  threads: [],
  focus: null,
  runs: [],
  runFocus: null,
  actions: [],
  busy: false,
  lit: [],
  edges: [],
  hot: [],
  deny: null,
  packets: [],
  done: false,
};

class Cancelled extends Error {}

let packetSeq = 0;

export function useSim() {
  const [s, setS] = useState<SimState>({ role: "maintainer", ...EMPTY });
  const gen = useRef(0);
  const speed = useRef(1);
  const [speedView, setSpeedView] = useState(1);
  const reduced = useRef(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

  const patch = useCallback((f: (s: SimState) => Partial<SimState>) => setS((p) => ({ ...p, ...f(p) })), []);

  const d = useMemo(() => {
    let my = gen.current;
    const check = () => {
      if (gen.current !== my) throw new Cancelled();
    };
    const sleep = (ms: number) =>
      new Promise<void>((res) => {
        setTimeout(res, ms / speed.current);
      }).then(check);
    const updThread = (id: string, f: (t: Thread) => Thread) => patch((p) => ({ threads: p.threads.map((t) => (t.id === id ? f(t) : t)) }));
    const updRun = (id: string, f: (r: Run) => Run) => patch((p) => ({ runs: p.runs.map((r) => (r.id === id ? f(r) : r)) }));

    const api = {
      bind() {
        my = gen.current;
      },
      sleep,
      role: () => sRef.current.role,
      say(text: string) {
        check();
        patch(() => ({ narration: text }));
      },
      async flow(edges: EdgeId[], opts: { deny?: boolean } = {}) {
        for (const e of edges) {
          check();
          const dur = reduced.current ? 60 : 620;
          const pk: Packet = { id: ++packetSeq, edge: e, t0: performance.now(), dur: dur / speed.current, deny: opts.deny };
          patch((p) => ({ packets: [...p.packets, pk], edges: [...p.edges.filter((x) => x !== e), e] }));
          await sleep(dur);
          const to = EDGE_TO[e];
          patch((p) => ({ packets: p.packets.filter((x) => x.id !== pk.id), lit: [...p.lit.filter((x) => x !== to), to] }));
        }
      },
      light(nodes: NodeId[]) {
        patch(() => ({ lit: nodes, edges: [] }));
      },
      hot(nodes: NodeId[]) {
        patch(() => ({ hot: nodes }));
      },
      deny(node: NodeId | null) {
        patch(() => ({ deny: node }));
      },
      thread(t: Omit<Thread, "items" | "labels" | "state"> & Partial<Thread>) {
        check();
        patch((p) => ({ threads: [...p.threads, { items: [], labels: [], state: "open", ...t }], focus: t.id }));
      },
      focus(id: string) {
        patch(() => ({ focus: id }));
      },
      post(id: string, item: Item) {
        check();
        updThread(id, (t) => ({ ...t, items: [...t.items, item] }));
        patch(() => ({ focus: id }));
      },
      status(id: string, f: (st: Extract<Item, { t: "status" }>) => Extract<Item, { t: "status" }>) {
        updThread(id, (t) => {
          const i = t.items.findIndex((x) => x.t === "status");
          if (i < 0) return t;
          const items = t.items.slice();
          items[i] = f(items[i] as Extract<Item, { t: "status" }>);
          return { ...t, items };
        });
      },
      label(id: string, add: string[], remove: string[] = []) {
        updThread(id, (t) => ({ ...t, labels: [...t.labels.filter((l) => !remove.includes(l) && !add.includes(l)), ...add] }));
      },
      close(id: string, state: "closed" | "merged") {
        updThread(id, (t) => ({ ...t, state }));
      },
      run(agent: string, title: string, steps: [string, StepKind][]) {
        check();
        const id = `${agent}-${++packetSeq}`;
        const run: Run = { id, agent, title, steps: steps.map(([name, kind]) => ({ name, kind, state: "wait" })), log: [], state: "running" };
        patch((p) => ({ runs: [...p.runs, run], runFocus: id }));
        const set = (name: string, state: StepState) =>
          updRun(id, (r) => ({ ...r, steps: r.steps.map((x) => (x.name === name ? { ...x, state } : x)) }));
        return {
          id,
          async step(name: string, body?: () => Promise<void>) {
            check();
            set(name, "run");
            patch(() => ({ runFocus: id }));
            if (body) await body();
            else await sleep(420);
            set(name, "done");
          },
          skip(name: string) {
            set(name, "skip");
          },
          fail(name: string) {
            set(name, "fail");
          },
          log(kind: Run["log"][number]["kind"], ...lines: string[]) {
            check();
            updRun(id, (r) => ({ ...r, log: [...r.log, ...lines.map((text) => ({ kind, text }))] }));
          },
          end(state: Run["state"] = "done") {
            updRun(id, (r) => ({
              ...r,
              state,
              steps: r.steps.map((x) => (x.state === "wait" ? { ...x, state: "skip" as StepState } : x)),
            }));
          },
        };
      },
      offer(actions: Action[]) {
        check();
        patch(() => ({ actions, busy: false }));
      },
      finish(text: string) {
        check();
        patch(() => ({ narration: text, actions: [], busy: false, done: true, lit: [], edges: [], hot: [] }));
      },
    };
    return api;
  }, [patch]);

  const sRef = useRef(s);
  sRef.current = s;

  const act = useCallback(
    async (a: Action) => {
      d.bind();
      patch(() => ({ busy: true, actions: [], deny: null }));
      try {
        await a.go();
      } catch (e) {
        if (!(e instanceof Cancelled)) throw e;
      }
    },
    [d, patch],
  );

  const reset = useCallback(
    (start: Action[], narration: string, role?: Role) => {
      gen.current++;
      d.bind();
      setS((p) => ({ ...EMPTY, role: role ?? p.role, actions: start, narration }));
    },
    [d],
  );

  const setRole = useCallback((role: Role) => patch(() => ({ role })), [patch]);
  const setSpeed = useCallback((v: number) => {
    speed.current = v;
    setSpeedView(v);
  }, []);

  return { s, d, act, reset, setRole, speed: speedView, setSpeed, patch };
}

export type Director = ReturnType<typeof useSim>["d"];

export const EDGE_TO: Record<EdgeId, NodeId> = {
  event: "relay",
  post: "worker",
  tick: "worker",
  route: "agent",
  start: "workflow",
  prompt: "turn",
  tools: "sandbox",
  model: "ai",
  report: "workflow",
  write: "github",
};
