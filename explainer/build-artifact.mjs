import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const dir = "dist/assets";
const files = readdirSync(dir);
const css = files.filter((f) => f.endsWith(".css")).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
const js = files.filter((f) => f.endsWith(".js")).map((f) => readFileSync(`${dir}/${f}`, "utf8")).join("\n");
const page = `<title>How oxc-factory works</title>
<meta name="claude:search" content="An interactive explainer of oxc-factory, an autonomous software factory of AI agents on Cloudflare that triage issues, review and merge pull requests, upgrade dependencies, and plan and build approved work. Click through the architecture diagram, trace events, browse each agent's steps, filter the labels and commands that trigger them, step through the self-development loop, and try the merge rules.">
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap">
<style>${css}</style>
<div id="root"></div>
<script type="module">${js.replaceAll("</script", "<\\/script")}</script>
`;
writeFileSync("dist/artifact.html", page);
console.log(`dist/artifact.html ${(page.length / 1024).toFixed(0)} KB`);
