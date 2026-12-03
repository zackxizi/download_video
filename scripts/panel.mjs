import { chromium } from "@playwright/test";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
const profile = mkdtempSync(resolve("test-results/panel-profile-"));
const server = spawn(process.execPath, ["scripts/server.mjs"], {
  env: { ...process.env, VIDEO_FIXTURE_PORT: "8766" },
});
let context;
try {
  await new Promise((ok, bad) => {
    server.stdout.once("data", ok);
    server.once("error", bad);
  });
  context = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ||
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--enable-extension-targets"],
  });
  const cdp = await context.browser().newBrowserCDPSession();
  const { id } = await cdp.send("Extensions.loadUnpacked", {
    path: resolve("dist"),
  });
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: resolve("test-results/downloads"),
  });
  const source = await context.newPage();
  await source.goto("http://127.0.0.1:8766/");
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.goto(`chrome-extension://${id}/tasks.html`);
  await source.bringToFront();
  await panel.locator(".media-list .download-card").first().waitFor();
  const rpc = (msg) =>
    panel.evaluate((msg) => chrome.runtime.sendMessage(msg), msg);
  const tabId = await panel.evaluate(
    async () =>
      (await chrome.tabs.query({ url: "http://127.0.0.1:8766/" }))[0].id,
  );
  const media = {
    id: "slow-ui",
    tabId,
    url: "http://127.0.0.1:8766/slow",
    title: "面板下载回归",
    kind: "file",
  };
  const before = await panel.evaluate(
    async () => (await chrome.tabs.query({})).length,
  );
  const job = await rpc({ type: "start", media, filename: "面板下载回归" });
  await panel.locator(".running-list .download-card").waitFor();
  assert.equal(
    await panel.evaluate(async () => (await chrome.tabs.query({})).length),
    before,
  );
  const second = await context.newPage();
  await second.goto("http://127.0.0.1:8766/frame.html");
  await panel.waitForFunction(
    () =>
      !document.querySelector('.media-list [data-media-url$="master.m3u8"]'),
  );
  assert.equal(await panel.locator(".running-list .download-card").count(), 1);
  await panel.screenshot({ path: "test-results/panel-narrow.png" });
  assert(
    await panel.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await panel.getByRole("button", { name: "取消下载", exact: true }).click();
  await panel.waitForFunction(
    () => !document.querySelector(".running-list .download-card"),
  );
  assert.equal(
    (await rpc({ type: "jobs" })).find((j) => j.id === job.id).state,
    "cancelled",
  );
  await panel.getByRole("button", { name: "移除记录", exact: true }).click();
  await panel.waitForFunction(
    () => !document.querySelector(".history .download-card"),
  );
  await panel.bringToFront();
  await panel.evaluate(() => {
    window.savedSidePanel = chrome.sidePanel;
    window.savedManifest = chrome.runtime.getManifest.bind(chrome.runtime);
    chrome.sidePanel = undefined;
    chrome.runtime.getManifest = () => ({
      ...window.savedManifest(),
      permissions: [],
    });
  });
  await panel.getByRole("button", { name: "侧边栏", exact: true }).click();
  await panel.getByText(/扩展仍使用旧权限/).waitFor();
  assert.equal(await panel.getByText(/Cannot read properties/).count(), 0);
  await panel.evaluate(() => {
    chrome.sidePanel = window.savedSidePanel;
    chrome.runtime.getManifest = window.savedManifest;
  });
  await panel.getByRole("button", { name: "侧边栏", exact: true }).click();
  await panel.waitForFunction(
    async () =>
      (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] }))
        .length > 0,
  );
  console.log(
    "PASS real native side panel opens from user click; no task tab created; source tab switching; narrow layout; inline progress/cancel/remove",
  );
} finally {
  await context?.close();
  server.kill();
  rmSync(profile, { recursive: true, force: true });
}
