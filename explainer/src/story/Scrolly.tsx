import { type ReactNode, useEffect, useRef, useState } from "react";

export interface StoryStep {
  title: string;
  body: ReactNode;
}

function useWide(min: number) {
  const q = `(min-width: ${min}px)`;
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [q]);
  return wide;
}

/**
 * The sticky-graphic pattern: on wide screens the graphic sticks while the steps scroll past
 * (IntersectionObserver picks the active step); on narrow ones it is a stepper with buttons and swipe.
 */
export function Scrolly({ id, steps, graphic }: { id: string; steps: StoryStep[]; graphic: (active: number) => ReactNode }) {
  const wide = useWide(960);
  const [active, setActive] = useState(0);
  const refs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    if (!wide) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setActive(Number((e.target as HTMLElement).dataset.i));
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    refs.current.forEach((el) => el && io.observe(el));
    return () => io.disconnect();
  }, [wide, steps.length]);

  const n = steps.length;
  const go = (k: number) => setActive(Math.max(0, Math.min(n - 1, k)));
  const touch = useRef<number | null>(null);

  if (!wide) {
    const s = steps[active];
    return (
      <div className="scrolly narrow" id={id}>
        <div className="scrolly-graphic">{graphic(active)}</div>
        <div
          className="step-card"
          onTouchStart={(e) => (touch.current = e.touches[0].clientX)}
          onTouchEnd={(e) => {
            if (touch.current === null) return;
            const dx = e.changedTouches[0].clientX - touch.current;
            if (Math.abs(dx) > 50) go(active + (dx < 0 ? 1 : -1));
            touch.current = null;
          }}
        >
          <div className="step-dots" aria-hidden="true">
            {steps.map((_, k) => (
              <i key={k} className={k === active ? "on" : k < active ? "past" : ""} />
            ))}
          </div>
          <div key={active} className="step-in">
            <h3>
              <span className="step-n">{active + 1}</span>
              {s.title}
            </h3>
            <div className="step-body">{s.body}</div>
          </div>
          <div className="btns">
            <button className="btn" disabled={active === 0} onClick={() => go(active - 1)}>
              Back
            </button>
            <button className="btn primary" disabled={active === n - 1} onClick={() => go(active + 1)}>
              Next
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="scrolly wide" id={id}>
      <div className="scrolly-steps">
        {steps.map((s, k) => (
          <div
            key={k}
            data-i={k}
            ref={(el) => {
              refs.current[k] = el;
            }}
            className={"scrolly-step" + (k === active ? " on" : "")}
          >
            <h3>
              <span className="step-n">{k + 1}</span>
              {s.title}
            </h3>
            <div className="step-body">{s.body}</div>
          </div>
        ))}
      </div>
      <div className="scrolly-graphic">{graphic(active)}</div>
    </div>
  );
}
