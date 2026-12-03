import * as commonmark from "commonmark";
import { neutralize } from "../apps/factory/src/markdown.ts";
const parser = new commonmark.Parser();
// Text that CommonMark renders as prose (not code), including inline code since we defuse it.
function prose(md: string): string[] {
  const out: string[] = [];
  const w = parser.parse(md).walker(); let e;
  while ((e = w.next())) {
    const n = e.node;
    if (!e.entering) continue;
    if (["text", "code", "html_inline", "html_block"].includes(n.type)) out.push(n.literal ?? "");
    if (n.type === "link" || n.type === "image") out.push(n.title ?? "");
  }
  return out;
}
const KW = /(?<![A-Za-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=[\s:]|$)/i;
const pieces = ["```", "````", "~~~", "  ```", "   ```", "    ```", "\t```", "- ", "> ", "1. ", "<pre>", "</pre>", "<div>", "", "fixes #1", "x", "`", "```js", "[a](b ", "'", "|", "| - |", "\r", "\r\n", "<!--", "-->", "    "];
let bad = 0, kept = 0;
function rnd(n: number) { return Math.floor(Math.random() * n); }
for (let t = 0; t < 300000; t++) {
  const lines: string[] = [];
  const count = 1 + rnd(7);
  for (let i = 0; i < count; i++) {
    let line = "";
    const parts = 1 + rnd(3);
    for (let j = 0; j < parts; j++) line += pieces[rnd(pieces.length)];
    lines.push(line);
  }
  const text = lines.join("\n");
  if (!/fixes #1/.test(text)) continue;
  for (const prefix of ["", "- **Blocking** a.ts: ", "x\n\n"]) {
    const out = prefix + neutralize(text, { comment: true });
    if (out.includes("fixes #1")) kept++;
    for (const s of prose(out)) if (KW.test(s)) { bad++; if (bad < 6) console.log(JSON.stringify(prefix + text)); }
  }
}
console.log({ bad, kept });
