import { useState } from "react";
import { formatDuration, formatTime } from "../format.ts";
import type { LogEntry } from "../run-view.ts";

type Filter = "all" | "exec" | "event";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "exec", label: "Commands" },
  { id: "event", label: "Milestones" },
];

export function LogView({ logs }: { logs: LogEntry[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [expandAll, setExpandAll] = useState(false);
  const shown = filter === "all" ? logs : logs.filter((entry) => entry.kind === filter);
  const counts = {
    all: logs.length,
    exec: logs.filter((entry) => entry.kind === "exec").length,
    event: logs.filter((entry) => entry.kind === "event").length,
  };

  return (
    <div className="logs">
      <div className="logs-toolbar">
        <div className="segmented" role="tablist" aria-label="Filter logs">
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={filter === id}
              className={filter === id ? "active" : undefined}
              onClick={() => setFilter(id)}
            >
              {label} <span className="count">{counts[id]}</span>
            </button>
          ))}
        </div>
        <button type="button" className="link-button" onClick={() => setExpandAll((v) => !v)}>
          {expandAll ? "Collapse all" : "Expand all"}
        </button>
      </div>
      {shown.length === 0 ? (
        <p className="muted logs-empty">
          No log entries. Logs can take a minute to arrive after a step runs.
        </p>
      ) : (
        <ol className="log-lines">
          {shown.map((entry) => (
            <li key={entry.id} className={`log-line level-${entry.level}`}>
              <LogLine entry={entry} open={expandAll} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function LogLine({ entry, open }: { entry: LogEntry; open: boolean }) {
  const time = <time className="log-time">{formatTime(entry.time)}</time>;

  if (entry.exec) {
    const { exec } = entry;
    const failed = exec.exitCode !== 0;
    return (
      // Re-mount when "expand all" flips, so it overrides each line's own toggle state.
      <details key={String(open)} open={open || undefined}>
        <summary>
          {time}
          <span className="tag">{exec.source}</span>
          <code className="log-command">{exec.command}</code>
          <span className={failed ? "exit exit-bad" : "exit"}>exit {exec.exitCode}</span>
          <span className="log-duration">{formatDuration(exec.durationMs)}</span>
        </summary>
        <div className="log-body">
          {exec.cwd ? <div className="muted">cwd {exec.cwd}</div> : null}
          {exec.stdinChars ? <div className="muted">stdin {exec.stdinChars} characters</div> : null}
          <Output label="stdout" text={exec.stdout} />
          <Output label="stderr" text={exec.stderr} />
          {!exec.stdout.trim() && !exec.stderr.trim() ? (
            <div className="muted">No output.</div>
          ) : null}
        </div>
      </details>
    );
  }

  if (entry.kind === "event" && (entry.details || entry.fieldsJson)) {
    return (
      <details key={String(open)} open={open || undefined}>
        <summary>
          {time}
          <span className="tag tag-event">{entry.title}</span>
          <code className="log-fields">{entry.summary}</code>
        </summary>
        <div className="log-body">
          {entry.details ? (
            <ul className="log-details">
              {entry.details.map((line, index) => (
                <li key={`${index}-${line}`}>{line}</li>
              ))}
            </ul>
          ) : null}
          {entry.fieldsJson ? <pre>{entry.fieldsJson}</pre> : null}
        </div>
      </details>
    );
  }

  return (
    <div className="log-plain">
      {time}
      <span className={entry.kind === "platform" ? "tag tag-platform" : "tag tag-event"}>
        {entry.kind === "platform" ? "runtime" : entry.title}
      </span>
      {entry.kind === "platform" ? <span className="log-message">{entry.title}</span> : null}
    </div>
  );
}

function Output({ label, text }: { label: string; text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="output">
      <div className="output-label">{label}</div>
      <pre>{text.trimEnd()}</pre>
    </div>
  );
}
