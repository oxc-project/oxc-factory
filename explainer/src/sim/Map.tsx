import { useEffect, useRef, useState } from "react";
import type { EdgeId, NodeId, Packet } from "./engine";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Layout {
  W: number;
  H: number;
  nodes: Record<NodeId, Box>;
  zone: Box;
  paths: Record<EdgeId, { d: string; lx: number; ly: number; anchor?: "start" | "middle" | "end" }>;
}

export const NODE_TEXT: Record<NodeId, [string, string]> = {
  github: ["GitHub", "issues · PRs"],
  relay: ["Relay", "Actions workflow"],
  cron: ["Cron", "Mondays"],
  worker: ["Worker", "POST /webhook"],
  agent: ["Agent", "Durable Object"],
  workflow: ["Workflow", "durable steps"],
  turn: ["Model turn", "no credentials"],
  sandbox: ["Sandbox", "fresh container"],
  ai: ["Workers AI", "model calls"],
};

export const EDGE_TEXT: Record<EdgeId, string> = {
  event: "event",
  post: "POST",
  tick: "weekly",
  route: "route",
  start: "start run",
  prompt: "prompt",
  tools: "commands",
  model: "model",
  report: "report",
  write: "every write to GitHub",
};

const w = 124;
const h = 58;
const WIDE: Layout = {
  W: 910,
  H: 430,
  nodes: {
    github: { x: 10, y: 80, w, h },
    relay: { x: 199, y: 80, w, h },
    cron: { x: 199, y: 210, w, h },
    worker: { x: 388, y: 80, w, h },
    agent: { x: 577, y: 80, w, h },
    workflow: { x: 766, y: 80, w, h },
    ai: { x: 388, y: 300, w, h },
    turn: { x: 577, y: 300, w, h },
    sandbox: { x: 766, y: 300, w, h },
  },
  zone: { x: 562, y: 258, w: 340, h: 162 },
  paths: {
    event: { d: "M134,109 H193", lx: 163, ly: 100 },
    post: { d: "M323,109 H382", lx: 352, ly: 100 },
    tick: { d: "M323,239 H420 V144", lx: 428, ly: 200, anchor: "start" },
    route: { d: "M512,109 H571", lx: 541, ly: 100 },
    start: { d: "M701,109 H760", lx: 730, ly: 100 },
    prompt: { d: "M800,138 V190 H617 V294", lx: 708, ly: 182 },
    report: { d: "M680,300 V222 H860 V144", lx: 868, ly: 196, anchor: "start" },
    tools: { d: "M701,329 H760", lx: 730, ly: 320 },
    model: { d: "M577,329 H518", lx: 547, ly: 320 },
    write: { d: "M828,80 V34 H72 V74", lx: 450, ly: 26 },
  },
};

const nw = 200;
const nh = 46;
const NARROW: Layout = {
  W: 380,
  H: 612,
  nodes: {
    github: { x: 20, y: 24, w: nw, h: nh },
    relay: { x: 20, y: 102, w: nw, h: nh },
    worker: { x: 20, y: 180, w: nw, h: nh },
    cron: { x: 245, y: 180, w: 115, h: nh },
    agent: { x: 20, y: 258, w: nw, h: nh },
    workflow: { x: 20, y: 336, w: nw, h: nh },
    turn: { x: 20, y: 446, w: nw, h: nh },
    sandbox: { x: 20, y: 540, w: nw, h: nh },
    ai: { x: 245, y: 446, w: 115, h: nh },
  },
  zone: { x: 8, y: 418, w: 226, h: 186 },
  paths: {
    event: { d: "M120,70 V96", lx: 128, ly: 87, anchor: "start" },
    post: { d: "M120,148 V174", lx: 128, ly: 165, anchor: "start" },
    tick: { d: "M245,203 H226", lx: 302, ly: 242 },
    route: { d: "M120,226 V252", lx: 128, ly: 243, anchor: "start" },
    start: { d: "M120,304 V330", lx: 128, ly: 321, anchor: "start" },
    prompt: { d: "M80,382 V440", lx: 72, ly: 414, anchor: "end" },
    report: { d: "M160,446 V408 H180 V388", lx: 188, ly: 414, anchor: "start" },
    tools: { d: "M120,492 V534", lx: 128, ly: 517, anchor: "start" },
    model: { d: "M220,469 H239", lx: 302, ly: 508 },
    write: { d: "M220,359 H366 V47 H226", lx: 360, ly: 378, anchor: "end" },
  },
};

export interface MapProps {
  lit?: NodeId[];
  /** Edges with a packet looping along them. */
  flowing?: EdgeId[];
  /** Edges drawn as already travelled. */
  edges?: EdgeId[];
  hot?: NodeId[];
  deny?: NodeId | null;
  packets?: Packet[];
  dim?: boolean;
  selected?: NodeId | null;
  onNode?: (id: NodeId) => void;
  label: string;
}

export function FactoryMap({ lit = [], flowing = [], edges = [], hot = [], deny = null, packets = [], selected = null, onNode, label }: MapProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const pathRefs = useRef<Partial<Record<EdgeId, SVGPathElement | null>>>({});
  const dotRefs = useRef<Map<string, SVGCircleElement>>(new Map());

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const L = narrow ? NARROW : WIDE;

  // Dots: loop along `flowing` edges, and one-shot `packets`.
  const flowKey = flowing.join(",");
  useEffect(() => {
    let raf = 0;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tick = () => {
      const now = performance.now();
      dotRefs.current.forEach((dot, key) => {
        const [kind, edge, extra] = key.split(":");
        const path = pathRefs.current[edge as EdgeId];
        if (!path) return;
        let t: number;
        if (kind === "loop") {
          const i = Number(extra);
          t = reduced ? 0.5 : ((now / 1400 + i * 0.18) % 1);
        } else {
          const pk = packets.find((p) => String(p.id) === extra);
          if (!pk) return;
          t = Math.min(1, Math.max(0, (now - pk.t0) / pk.dur));
        }
        const len = path.getTotalLength();
        const pt = path.getPointAtLength(len * t);
        dot.setAttribute("cx", String(pt.x));
        dot.setAttribute("cy", String(pt.y));
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [flowKey, packets, narrow]);

  const isLit = new Set(lit);
  const isHot = new Set(hot);
  const isEdge = new Set([...edges, ...flowing, ...packets.map((p) => p.edge)]);

  return (
    <div className="map" ref={wrap}>
      <svg viewBox={`0 0 ${L.W} ${L.H}`} role="img" aria-label={label}>
        <defs>
          <marker id="m-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="m-arr" />
          </marker>
          <marker id="m-arr-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" className="m-arr-on" />
          </marker>
        </defs>
        <rect className="m-zone" x={L.zone.x} y={L.zone.y} width={L.zone.w} height={L.zone.h} rx="14" />
        <text className="m-zone-label" x={L.zone.x + 12} y={L.zone.y + L.zone.h - 10}>
          sandboxed · holds no tokens
        </text>
        {(Object.keys(L.paths) as EdgeId[]).map((id) => {
          const p = L.paths[id];
          const on = isEdge.has(id);
          return (
            <g key={id} className={"m-edge" + (on ? " on" : "") + (id === "write" ? " write" : "")}>
              <path
                ref={(el) => {
                  pathRefs.current[id] = el;
                }}
                d={p.d}
                markerEnd={on ? "url(#m-arr-on)" : "url(#m-arr)"}
              />
              <text x={p.lx} y={p.ly} textAnchor={p.anchor ?? "middle"}>
                {EDGE_TEXT[id]}
              </text>
            </g>
          );
        })}
        {(Object.keys(L.nodes) as NodeId[]).map((id) => {
          const b = L.nodes[id];
          const [t1, t2] = NODE_TEXT[id];
          const cls = "m-node" + (isLit.has(id) ? " lit" : "") + (isHot.has(id) ? " hot" : "") + (deny === id ? " deny" : "") + (selected === id ? " sel" : "") + (onNode ? " click" : "");
          return (
            <g
              key={id}
              className={cls}
              {...(onNode
                ? {
                    role: "button",
                    tabIndex: 0,
                    "aria-label": `${t1}: ${t2}`,
                    onClick: () => onNode(id),
                    onKeyDown: (e: React.KeyboardEvent) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onNode(id);
                      }
                    },
                  }
                : {})}
            >
              <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="10" />
              <text className="t1" x={b.x + b.w / 2} y={b.y + b.h / 2 - (narrow ? 1 : 3)} textAnchor="middle">
                {t1}
              </text>
              <text className="t2" x={b.x + b.w / 2} y={b.y + b.h / 2 + (narrow ? 14 : 15)} textAnchor="middle">
                {t2}
              </text>
            </g>
          );
        })}
        {flowing.map((e, i) => (
          <circle
            key={`loop:${e}:${i}`}
            className="m-dot"
            r="6"
            cx="-20"
            cy="-20"
            ref={(el) => {
              const k = `loop:${e}:${i}`;
              if (el) dotRefs.current.set(k, el);
              else dotRefs.current.delete(k);
            }}
          />
        ))}
        {packets.map((p) => (
          <circle
            key={`pk:${p.edge}:${p.id}`}
            className={"m-dot" + (p.deny ? " deny" : "")}
            r="7"
            cx="-20"
            cy="-20"
            ref={(el) => {
              const k = `pk:${p.edge}:${p.id}`;
              if (el) dotRefs.current.set(k, el);
              else dotRefs.current.delete(k);
            }}
          />
        ))}
      </svg>
    </div>
  );
}
