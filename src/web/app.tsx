/** The website: what the factory is doing, what each run did, and the settings. Server-rendered. */
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { FC, PropsWithChildren } from "hono/jsx";
import { MODELS } from "../core/model.ts";
import { STATES } from "../core/render.ts";
import type { Overview } from "../core/repo.ts";
import { repoStub, runnerStub } from "../core/stubs.ts";
import { KINDS, LEVELS, MERGE_RULES, type Kind } from "../core/settings.ts";
import type { Item, Run } from "../core/types.ts";
import { isAdmin, sameOrigin, viewer } from "./auth.ts";
import css from "./style.css?raw";

type App = { Bindings: Env; Variables: { email: string } };
const app = new Hono<App>();

app.use(
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'none'"],
      styleSrc: ["'unsafe-inline'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
    },
    // Under the default, `no-referrer`, browsers send forms with `Origin: null`, which
    // `sameOrigin()` must refuse.
    referrerPolicy: "same-origin",
  }),
);
app.use(async (c, next) => {
  const email = await viewer(c.req.raw, c.env);
  if (email === null) return c.text("Sign in through Cloudflare Access.", 403);
  c.set("email", email);
  c.header("Cache-Control", "no-store");
  await next();
});

export const repos = (env: Env): string[] => env.REPOS.split(/[\s,]+/).filter(Boolean);

const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const money = (usd: number) => `$${usd.toFixed(2)}`;
const minutes = (run: Run) =>
  run.endedAt
    ? `${Math.max(1, Math.round((run.endedAt - run.startedAt) / 60_000))} min`
    : "running";

const Page: FC<PropsWithChildren<{ title: string; repo?: string }>> = ({
  title,
  repo,
  children,
}) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title}</title>
      <style dangerouslySetInnerHTML={{ __html: css }} />
    </head>
    <body>
      <header>
        <a href="/">oxc-factory</a>
        {repo && (
          <nav>
            <a href={`/${repo}`}>{repo}</a>
            <a href={`/${repo}/settings`}>Settings</a>
          </nav>
        )}
      </header>
      <main>
        <h1>{title}</h1>
        {children}
      </main>
    </body>
  </html>
);

const Github: FC<{ repo: string; number: number }> = ({ repo, number }) => (
  <a href={`https://github.com/${repo}/issues/${number}`}>#{number}</a>
);

const Items: FC<{ repo: string; items: Item[] }> = ({ repo, items }) => (
  <table>
    <thead>
      <tr>
        <th>Item</th>
        <th>State</th>
        <th>Note</th>
      </tr>
    </thead>
    <tbody>
      {items.map((item) => (
        <tr>
          <td>
            <a href={`/${repo}/items/${item.id}`}>{item.title}</a>{" "}
            <Github repo={repo} number={item.data.pr ?? item.number} />
          </td>
          <td>
            <span class={`state ${item.state}`}>{STATES[item.state]}</span>
          </td>
          <td>{item.note.slice(0, 200)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const Runs: FC<{ repo: string; runs: Run[] }> = ({ repo, runs }) => (
  <table>
    <thead>
      <tr>
        <th>Run</th>
        <th>Result</th>
        <th>Started</th>
        <th>Took</th>
        <th>Cost</th>
      </tr>
    </thead>
    <tbody>
      {runs.map((run) => (
        <tr>
          <td>
            <a href={`/${repo}/runs/${run.id}`}>
              {run.agent}
              {run.mode && ` (${run.mode})`}
            </a>{" "}
            {run.item}
          </td>
          <td>
            <span class={`state ${run.status}`}>{run.status}</span>
          </td>
          <td>{when(run.startedAt)}</td>
          <td>{minutes(run)}</td>
          <td>{money(run.costUsd)}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const Events: FC<{ events: Overview["events"] }> = ({ events }) => (
  <ul class="events">
    {events.map((event) => (
      <li>
        <time>{when(event.at)}</time> {event.item && <b>{event.item}</b>} {event.text}
      </li>
    ))}
  </ul>
);

const Empty: FC<{ what: string }> = ({ what }) => <p class="quiet">No {what} yet.</p>;

app.get("/", async (c) => {
  const all = await Promise.all(repos(c.env).map((repo) => repoStub(c.env, repo).overview()));
  return c.html(
    <Page title="Repositories">
      <table>
        <thead>
          <tr>
            <th>Repository</th>
            <th>Level</th>
            <th>Active</th>
            <th>Needs a person</th>
            <th>Merged, 30 days</th>
          </tr>
        </thead>
        <tbody>
          {all.map(({ repo, settings, items, score }) => (
            <tr>
              <td>
                <a href={`/${repo}`}>{repo}</a>
              </td>
              <td>
                {settings.paused ? "Paused" : `${settings.level} ${LEVELS[settings.level]!.name}`}
              </td>
              <td>{items.filter((item) => item.state !== "done").length}</td>
              <td>{items.filter((item) => item.state === "needs-human").length}</td>
              <td>{score.merged}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Page>,
  );
});

const repo = new Hono<App>();
repo.use(async (c, next) => {
  // Only the configured repositories: any other name would create a new Durable Object.
  if (!repos(c.env).includes(`${c.req.param("owner")}/${c.req.param("name")}`)) return c.notFound();
  await next();
});
const nameOf = (c: { req: { param(key: string): string | undefined } }) =>
  `${c.req.param("owner")}/${c.req.param("name")}`;

repo.get("/", async (c) => {
  const name = nameOf(c);
  const { settings, items, runs, events, spentToday, problem, snapshotAt, score } = await repoStub(
    c.env,
    name,
  ).overview();
  const facts: [string, string][] = [
    ["Level", settings.paused ? "Paused" : `${settings.level} ${LEVELS[settings.level]!.name}`],
    ["Spent today", `${money(spentToday)} of ${money(settings.dailyBudgetUsd)}`],
    ["Merged", String(score.merged)],
    ["Without help", String(score.alone)],
    ["Reverted", String(score.reverted)],
    ["Sent to a person", String(score.sent)],
    ["Cost per merge", score.costPerMerge === null ? "–" : money(score.costPerMerge)],
    ["Sandbox built", snapshotAt ? when(snapshotAt) : "Not yet"],
  ];
  return c.html(
    <Page title={name} repo={name}>
      {problem && <p class="problem">{problem}</p>}
      <dl>
        {facts.map(([label, value]) => (
          <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p class="quiet">Merges, reverts and cost cover the last 30 days.</p>
      <h2>Work</h2>
      {items.length > 0 ? <Items repo={name} items={items} /> : <Empty what="work" />}
      <h2>Runs</h2>
      {runs.length > 0 ? <Runs repo={name} runs={runs} /> : <Empty what="runs" />}
      <h2>Log</h2>
      <Events events={events} />
    </Page>,
  );
});

repo.get("/items/:id", async (c) => {
  const name = nameOf(c);
  const found = await repoStub(c.env, name).detail(c.req.param("id"));
  if (!found) return c.notFound();
  const { item, children, runs, events } = found;
  const { body: _, ...data } = item.data;
  return c.html(
    <Page title={item.title} repo={name}>
      <p>
        <span class={`state ${item.state}`}>{STATES[item.state]}</span>{" "}
        <Github repo={name} number={item.data.pr ?? item.number} /> {item.note}
      </p>
      {children.length > 0 && (
        <>
          <h2>Tasks</h2>
          <Items repo={name} items={children} />
        </>
      )}
      <h2>Runs</h2>
      {runs.length > 0 ? <Runs repo={name} runs={runs} /> : <Empty what="runs" />}
      <h2>Log</h2>
      <Events events={events} />
      <details>
        <summary>Everything stored</summary>
        <pre>{JSON.stringify(data, null, 2)}</pre>
      </details>
    </Page>,
  );
});

repo.get("/runs/:id", async (c) => {
  const name = nameOf(c);
  const run = await repoStub(c.env, name).run(c.req.param("id"));
  if (!run) return c.notFound();
  const runner = await runnerStub(c.env, run.id);
  const log = await runner.log();
  return c.html(
    <Page title={`${run.agent}${run.mode ? ` (${run.mode})` : ""}`} repo={name}>
      <p>
        <span class={`state ${run.status}`}>{run.status}</span> {when(run.startedAt)},{" "}
        {minutes(run)}, {money(run.costUsd)}, {run.tokens.toLocaleString("en")} tokens.{" "}
        {run.item && <a href={`/${name}/items/${run.item}`}>{run.item}</a>}
      </p>
      <h2>Stages</h2>
      <Events events={log.notes.map((note) => ({ ...note, item: null }))} />
      <h2>Result</h2>
      <pre>{pretty(run.outcome) || "None yet."}</pre>
      <h2>Conversation</h2>
      {log.messages.flatMap((message) =>
        message.parts.map((part) => (
          <details open={part.type === "text"}>
            <summary>
              {message.role}: {part.type}
            </summary>
            <pre>{part.text}</pre>
          </details>
        )),
      )}
    </Page>,
  );
});

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const Settings: FC<{ repo: string; overview: Overview; admin: boolean; message?: string }> = ({
  repo: name,
  overview,
  admin,
  message,
}) => {
  const { settings } = overview;
  const Model: FC<{ name: "buildModel" | "reviewModel"; label: string }> = ({
    name: field,
    label,
  }) => (
    <label>
      {label}
      <select name={field}>
        {Object.entries(MODELS).map(([id, model]) => (
          <option value={id} selected={settings[field] === id}>
            {model.name}
          </option>
        ))}
      </select>
    </label>
  );
  const Check: FC<{ name: "paused" | "scout" | "reviewBots"; label: string }> = ({
    name: field,
    label,
  }) => (
    <label class="check">
      <input type="checkbox" name={field} checked={settings[field]} /> {label}
    </label>
  );
  return (
    <Page title="Settings" repo={name}>
      {message && <p class="problem">{message}</p>}
      {!admin && <p class="quiet">Only an admin can change these.</p>}
      <form method="post">
        <fieldset disabled={!admin}>
          <legend>Autonomy</legend>
          {LEVELS.map(({ level, name: title, may }) => (
            <label class="check">
              <input
                type="radio"
                name="level"
                value={String(level)}
                checked={settings.level === level}
              />{" "}
              <b>
                {level} {title}.
              </b>{" "}
              {may}
            </label>
          ))}
          <Check name="paused" label="Pause: start nothing, write nothing" />
        </fieldset>
        <fieldset disabled={!admin}>
          <legend>Merging, at level 3</legend>
          {(Object.keys(KINDS) as Kind[]).map((kind) => (
            <label>
              {KINDS[kind]}
              <select name={`merge-${kind}`}>
                {Object.entries(MERGE_RULES).map(([value, label]) => (
                  <option value={value} selected={settings.merge[kind] === value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            Low-risk paths, one per line
            <textarea name="lowRiskPaths" rows={5}>
              {settings.lowRiskPaths.join("\n")}
            </textarea>
          </label>
        </fieldset>
        <fieldset disabled={!admin}>
          <legend>Limits</legend>
          <label>
            Runs at once
            <input type="number" name="maxRuns" min="1" max="20" value={String(settings.maxRuns)} />
          </label>
          <label>
            Budget per day, in dollars
            <input
              type="number"
              name="dailyBudgetUsd"
              min="0"
              step="0.01"
              value={String(settings.dailyBudgetUsd)}
            />
          </label>
          <Check name="scout" label="Look for work nobody reported" />
          <Check name="reviewBots" label="Review pull requests from other bots" />
        </fieldset>
        <fieldset disabled={!admin}>
          <legend>Models</legend>
          <Model name="buildModel" label="Build and resolve conflicts" />
          <Model name="reviewModel" label="Everything else" />
        </fieldset>
        {admin && <button>Save</button>}
      </form>
    </Page>
  );
};

repo.get("/settings", async (c) => {
  const name = nameOf(c);
  const overview = await repoStub(c.env, name).overview();
  return c.html(<Settings repo={name} overview={overview} admin={isAdmin(c.var.email, c.env)} />);
});

repo.post("/settings", async (c) => {
  if (!sameOrigin(c.req.raw) || !isAdmin(c.var.email, c.env)) return c.text("Not allowed.", 403);
  const name = nameOf(c);
  const form = await c.req.formData();
  const text = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" ? value : "";
  };
  const problem = await repoStub(c.env, name).saveSettings(
    {
      level: Number(text("level")),
      paused: form.has("paused"),
      merge: {
        bug: text("merge-bug"),
        feature: text("merge-feature"),
        chore: text("merge-chore"),
      },
      lowRiskPaths: text("lowRiskPaths")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      maxRuns: Number(text("maxRuns")),
      dailyBudgetUsd: Number(text("dailyBudgetUsd")),
      scout: form.has("scout"),
      reviewBots: form.has("reviewBots"),
      buildModel: text("buildModel"),
      reviewModel: text("reviewModel"),
    },
    c.var.email,
  );
  if (problem === null) return c.redirect(`/${name}/settings`, 303);
  const overview = await repoStub(c.env, name).overview();
  return c.html(<Settings repo={name} overview={overview} admin message={problem} />, 400);
});

app.route("/:owner/:name", repo);
export default app;
