import { useEffect, useRef, useState } from "react";
import { LOOP, TASK_STATES } from "./data";

export function Loop() {
  const [i, setI] = useState(0);
  const fig = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(480);

  useEffect(() => {
    const el = fig.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize(Math.min(el.clientWidth, 520)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = LOOP.length;
  const go = (k: number) => setI((k + n) % n);
  const stage = LOOP[i];
  const showLabels = size >= 440;
  const S = size;
  const cx = S / 2;
  const cy = S / 2;
  const r = showLabels ? S * 0.33 : S * 0.38;
  const at = (k: number, rr: number) => {
    const t = (k / n) * Math.PI * 2 - Math.PI / 2;
    return [cx + rr * Math.cos(t), cy + rr * Math.sin(t)] as const;
  };
  const progress = ((i + 0.5) / n) * Math.PI * 2;
  const end = at(i, r);
  const arc = `M${cx},${cy - r} A${r},${r} 0 ${progress - Math.PI / n > Math.PI ? 1 : 0} 1 ${end[0]},${end[1]}`;

  return (
    <div
      className="loop"
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") go(i + 1);
        if (e.key === "ArrowLeft") go(i - 1);
      }}
    >
      <div className="loop-fig" ref={fig}>
        <svg width={S} height={S} viewBox={`0 0 ${S} ${S}`} role="img" aria-label="The self-development loop: twelve stages from a direction issue to a finished board, alternating between people and the factory.">
          <circle className="ring" cx={cx} cy={cy} r={r} />
          {i > 0 && <path className="ring-done" d={arc} />}
          {LOOP.map((s, k) => {
            const [x, y] = at(k, r);
            const [lx, ly] = at(k, r + 30);
            const anchor = Math.abs(lx - cx) < 12 ? "middle" : lx > cx ? "start" : "end";
            return (
              <g
                key={s.short}
                className={"stop " + s.actor + (k === i ? " cur" : "") + (k < i ? " past" : "")}
                onClick={() => setI(k)}
                role="button"
                tabIndex={0}
                aria-label={`${k + 1}. ${s.title}`}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setI(k);
                  }
                }}
              >
                <circle cx={x} cy={y} r={k === i ? 17 : 13} />
                <text x={x} y={y + 4.5} textAnchor="middle" className="num">
                  {k + 1}
                </text>
                {showLabels && (
                  <text x={lx} y={ly + 5} textAnchor={anchor} className="lab">
                    {s.short}
                  </text>
                )}
              </g>
            );
          })}
          <text x={cx} y={cy - 8} textAnchor="middle" className="center-big">
            {stage.short}
          </text>
          <text x={cx} y={cy + 18} textAnchor="middle" className={"center-small " + stage.actor}>
            {stage.actor === "person" ? "a person acts" : "the factory acts"}
          </text>
        </svg>
      </div>
      <div className="loop-text">
        <div className="loop-count">
          Stage {i + 1} of {n}
        </div>
        <h3>{stage.title}</h3>
        <p>{stage.body}</p>
        <p className="see">
          <b>On GitHub:</b> {stage.see}
        </p>
        <div className="btns">
          <button className="btn" onClick={() => go(i - 1)}>
            Back
          </button>
          <button className="btn primary" onClick={() => go(i + 1)}>
            {i === n - 1 ? "Start again" : "Next stage"}
          </button>
        </div>
        <p className="hint">Arrow keys work too. Pink stages are a person's move, blue ones the factory's.</p>
      </div>
    </div>
  );
}

export function TaskStates() {
  const [sel, setSel] = useState("in-review");
  const info = TASK_STATES.find((s) => s.id === sel) ?? TASK_STATES[0];
  const main = TASK_STATES.filter((s) => s.path === "main");
  const side = TASK_STATES.filter((s) => s.path === "side");
  return (
    <div className="states">
      <div className="state-row">
        {main.map((s, k) => (
          <span key={s.id} className="state-cell">
            <button className={"state" + (sel === s.id ? " on" : "")} onClick={() => setSel(s.id)}>
              {s.id}
            </button>
            {s.id === "fixing" && <span className="loopback" aria-hidden="true">↺ back to in-review</span>}
            {k < main.length - 1 && (
              <span className="arrow" aria-hidden="true">
                →
              </span>
            )}
          </span>
        ))}
      </div>
      <div className="state-row side">
        <span className="side-label">Off the main path</span>
        {side.map((s) => (
          <button key={s.id} className={"state side" + (sel === s.id ? " on" : "")} onClick={() => setSel(s.id)}>
            {s.id}
          </button>
        ))}
      </div>
      <p className="state-info" aria-live="polite">
        <code>{info.id}</code> {info.body}
      </p>
    </div>
  );
}
