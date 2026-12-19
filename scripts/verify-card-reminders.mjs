// Build the embedded app first with npm run spatial:build:hosted.
// Only a fresh Vite origin, its in-memory browser profile and local card assets are used.
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import path from "node:path";

process.env.VITE_MIND_ATLAS_PUBLIC_SERVICE = "true";
process.env.VITE_MIND_ATLAS_SERVICE_URL = "http://127.0.0.1:1";
const server = await createServer({
  configLoader: "runner",
  server: { host: "127.0.0.1", port: 59431, hmr: false },
});
let browser;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0];
  browser = await chromium.launch().catch(() => chromium.launch({ channel: "msedge" }));
  const viewport = process.argv.includes("--mobile") ? { width: 390, height: 844 } : { width: 1280, height: 820 };
  const mobile = viewport.width < 500;
  const page = await browser.newPage({
    locale: "ja-JP", serviceWorkers: "block", viewport, isMobile: mobile, hasTouch: mobile,
  });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin) || url.pathname.startsWith("/api/")) {
      return route.fulfill({ status: 503, json: { error: "offline" } });
    }
    if (url.pathname.startsWith("/card/")) {
      const file = url.pathname.slice(6) || "index.html";
      return route.fulfill({ path: path.join("dist-spatial", file) });
    }
    return route.continue();
  });
  await page.addInitScript(() => {
    localStorage.setItem("mind-atlas-onboarding-v1", JSON.stringify({
      version: 1, firstRun: false, rootNodeCreated: true, pan: true, zoom: true, nodeDrag: true,
      childNodeCreated: true, spaceBasicsCompleted: true, basicCompleted: true, aiUnlocked: true,
      titlePromptApplied: true, completedAt: new Date().toISOString(),
    }));
  });
  await page.goto(origin + "?lang=ja", { timeout: 90000 });
  await page.waitForSelector("canvas");
  await page.waitForFunction(async () =>
    (await import("/src/store/atlasStore.ts")).useAtlasStore.getState().notebookPersistenceStatus === "ready",
  );
  const nodeId = await page.evaluate(async () => {
    const { useAtlasStore, waitForNotebookSavesToSettle } = await import("/src/store/atlasStore.ts");
    const { replaceSpaceReminders } = await import("/src/planet/cardBridge.ts");
    const { idbSet } = await import("/spatial/src/lib/idb.ts");
    const store = useAtlasStore.getState;
    const [nodeId] = store().addChildNodes(store().atlasRoot.id, [{ title: "通常通知", body: "通常通知" }], { focus: false });
    const planetId = store().assignCardPlanet(nodeId);
    const at = Date.now() - 10000;
    const cards = Object.fromEntries(["Alpha", "Beta", "Gamma"].map((title, i) => [
      "test-" + i, { title, kind: "note", x: (i - 1) * 850, y: i * 230, reminder: { at } },
    ]));
    await idbSet("spaces", "test", { id: "test", title: "test", anchor: { planetId, nodeId }, cards });
    replaceSpaceReminders("test", Object.entries(cards).map(([cardId, card]) => ({
      cardId, title: card.title, planetId, spaceTitle: "test", at,
    })));
    // Leave the index pending until the notebook loads on the next visit.
    store().setNodeReminder(nodeId, new Date(at).toISOString());
    store().tickNotificationPulses();
    await waitForNotebookSavesToSettle();
    return nodeId;
  });
  await page.reload({ timeout: 90000 });
  const state = () => page.evaluate(async () => {
    const { useAtlasStore } = await import("/src/store/atlasStore.ts");
    const s = useAtlasStore.getState();
    return [s.selectedNodeId, s.focusRequest?.nodeId, s.notificationSnoozePrompt?.nodeId ?? null];
  });
  const links = page.locator(".unread-notification-link:not(.is-voice-log)");
  const reminders = links.filter({ hasText: "カード内からの通知" });
  await expect(reminders).toHaveCount(3, { timeout: 15000 });
  await page.reload({ timeout: 90000 });
  await expect(reminders).toHaveCount(3, { timeout: 15000 });
  for (const [title, id] of [["Gamma", "test-2"], ["Alpha", "test-0"]]) {
    await reminders.filter({ hasText: title }).click();
    expect(await state()).toEqual([nodeId, nodeId, null]);
    const card = page.frameLocator(".planet-gate-frame.is-shown iframe").locator("[data-card-id].selected");
    await expect(card).toHaveAttribute("data-card-id", id, { timeout: 15000 });
    expect(await card.evaluate(() => document.activeElement?.matches("input, textarea, [contenteditable=true]"))).toBe(false);
    const offset = () => card.evaluate(el => {
      const r = el.getBoundingClientRect();
      return Math.hypot(r.x + r.width / 2 - innerWidth / 2, r.y + r.height / 2 - innerHeight / 2);
    });
    await expect.poll(offset, { timeout: 20000 }).toBeLessThan(3);
    await page.waitForTimeout(600);
    expect(await offset()).toBeLessThan(3);
    console.log(title, id, "offset(px)", await offset());
    await page.goBack();
    await page.locator(".planet-gate-frame.is-parked").waitFor({ state: "attached" });
    // The gate takes no new dive until the rise back to the universe ends.
    await expect(page.locator(".planet-gate-overlay.is-active")).toHaveCount(0, { timeout: 5000 });
  }
  await expect(reminders).toHaveCount(1);
  await links.filter({ hasText: "通常通知" }).click();
  expect(await state()).toEqual([nodeId, nodeId, nodeId]);
  await expect(links).toHaveCount(1);
  await expect(reminders).toContainText("Beta");
  await expect(page.locator(".planet-gate-frame")).toHaveClass(/is-parked/);
  expect(errors).toEqual([]);
  console.log("Normal node reminder focused and offered snooze. Beta remains unread.");
} finally {
  await browser?.close();
  await server.close();
}
