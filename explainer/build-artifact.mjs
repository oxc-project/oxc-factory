import { readFileSync, readdirSync, writeFileSync } from "node:fs";

// Usage: node build-artifact.mjs [distDir] [title] [search text]
const dist = process.argv[2] ?? "dist";
const dir = `${dist}/assets`;
const files = readdirSync(dir);
const css = files.filter((f) => f.endsWith(".css")).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
const js = files.filter((f) => f.endsWith(".js")).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
const title = process.argv[3] ?? "Inside oxc-factory";
const search = process.argv[4] ?? "An interactive explainer of oxc-factory, AI agents on Cloudflare that maintain a GitHub repository without holding credentials. Follow one bug report and one planned feature step by step on an animated system map and plan board, predict what the safety rules do in short quizzes, and check whether a pull request would merge. Scrollytelling with a sticky diagram, like an explorable explanation.";
const page = `<title>${title}</title>
<meta name="claude:search" content="${search}">
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500;600&display=swap">
<style>${css}</style>
<div id="root"></div>
<script type="module">${js.replaceAll("</script", "<\\/script")}</script>
`;
writeFileSync(`${dist}/artifact.html`, page);
console.log(`${dist}/artifact.html ${(page.length / 1024).toFixed(0)} KB`);
