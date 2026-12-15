// Proves the UI checks cannot reach the owner's notebooks (verify-isolation.mjs).
//
// Mode: local-only (verification tooling). Nothing here touches the owner's
// bridge, dev server or server-data: it starts its own Vite on a free port and
// a stand-in bridge that only counts requests.
//
// 1. A plain browser page on that app does reach the stand-in's atlas link,
//    so the count below can see a leak.
// 2. Steps of verify-ui that load their own notebooks (the calendar and the
//    search fixtures; on 2026-12-14 such fixtures replaced the owner's space)
//    run against the same app, and the stand-in must see no atlas link, cloud
//    or spaces request from them.
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";
import { isOwnerDataRequest } from "./verify-isolation.mjs";

const steps = process.argv.slice(2).length ? process.argv.slice(2) : ["calendar", "search"];
const hits = [];
const bridge = createHttpServer((request, response) => {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  const url = new URL(request.url, "http://stand-in");
  if (request.method !== "OPTIONS" && isOwnerDataRequest(url)) hits.push(`${request.method} ${url.pathname}`);
  const send = (body, status = 200) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  if (request.method === "OPTIONS") return response.end();
  if (url.pathname === "/health") return send({ ok: true, bridge: "stand-in" });
  if (url.pathname === "/api/agent-runs/inbox") return send({ items: [] });
  if (url.pathname.startsWith("/api/atlas-link/ops/pending")) return send({ ops: [], latest: null });
  if (url.pathname === "/api/atlas-link/copy") return send({ updatedAt: new Date().toISOString() });
  return send({ error: "stand-in bridge" }, 503);
});
await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;
process.env.VITE_MIND_ATLAS_PUBLIC_SERVICE = "false";
process.env.VITE_MIND_ATLAS_BRIDGE_URL = bridgeUrl;

const probe = createHttpServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
// Vite as the owner runs it (its own process, so dependency reloads work),
// on a free port, plain HTTP, pointed at the stand-in.
const viteEnv = { ...process.env };
delete viteEnv.MIND_ATLAS_HTTPS_KEY;
delete viteEnv.MIND_ATLAS_HTTPS_CERT;
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--configLoader", "runner", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  env: viteEnv,
  stdio: "ignore",
  windowsHide: true,
});
const baseUrl = `http://127.0.0.1:${port}/`;
for (const until = Date.now() + 60_000; ; ) {
  if (await fetch(baseUrl).then((answer) => answer.ok, () => false)) break;
  if (Date.now() > until) throw new Error("Vite did not start");
  await new Promise((resolve) => setTimeout(resolve, 500));
}

let failed = false;
let browser;
try {
  // 1. Without the isolation, the app reaches the atlas link.
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ channel: "msedge", headless: true });
  }
  const page = await browser.newPage();
  // The first load waits for Vite to prepare the dependencies.
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 900_000 });
  const deadline = Date.now() + 30_000;
  while (!hits.some((hit) => hit.includes("/api/atlas-link/")) && Date.now() < deadline) await page.waitForTimeout(250);
  await browser.close();
  browser = null;
  const reached = hits.some((hit) => hit.includes("/api/atlas-link/"));
  console.log(`${reached ? "ok  " : "FAIL"} a plain page reaches the atlas link (${hits.length} request(s)), so a leak would be seen`);
  if (!reached) failed = true;

  // 2. The UI checks, isolated, never do.
  hits.length = 0;
  for (const step of steps) {
    const child = spawn(process.execPath, ["scripts/verify-ui.mjs", step], {
      env: { ...process.env, MIND_ATLAS_URL: baseUrl },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const code = await new Promise((resolve) => child.on("exit", resolve));
    const leaked = hits.splice(0);
    console.log(`${code === 0 ? "ok  " : "FAIL"} verify-ui ${step} passes against the stand-in (exit ${code})`);
    console.log(`${leaked.length === 0 ? "ok  " : "FAIL"} verify-ui ${step} sends nothing to the atlas link, cloud or spaces${leaked.length ? `: ${leaked.slice(0, 5).join(", ")}` : ""}`);
    if (code !== 0) console.log(output.split("\n").slice(-25).join("\n"));
    if (code !== 0 || leaked.length) failed = true;
  }
} finally {
  await browser?.close();
  vite.kill();
  bridge.closeAllConnections();
  await new Promise((resolve) => bridge.close(resolve));
}
console.log(failed ? "FAILED: UI test isolation" : "PASSED: UI test isolation");
process.exitCode = failed ? 1 : 0;
