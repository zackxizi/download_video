import { chromium } from "@playwright/test";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
import assert from "node:assert/strict";
const root = resolve(".");
const origin = `http://127.0.0.1:${process.env.VIDEO_FIXTURE_PORT || 8765}`;
const server = spawn(process.execPath, ["scripts/server.mjs"], {
  stdio: "pipe",
});
const errors = [];
let context;
mkdirSync("test-results", { recursive: true });
const profile = mkdtempSync(resolve("test-results/profile-"));
try {
  await new Promise((ok, bad) => {
    server.stdout.once("data", ok);
    server.once("error", bad);
    server.once("exit", (code) =>
      bad(new Error(`Fixture server exited ${code}`)),
    );
  });
  context = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--enable-extension-targets"],
    acceptDownloads: true,
  });
  context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.message)));
  const session = await context.browser().newBrowserCDPSession();
  const loaded = await session.send("Extensions.loadUnpacked", {
    path: resolve("dist"),
  });
  await session.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: resolve("test-results/downloads"),
    eventsEnabled: true,
  });
  const id = loaded.id;
  let control = await context.newPage();
  await control.goto(`chrome-extension://${id}/tasks.html`);
  const rpc = (msg) =>
    control.evaluate((msg) => chrome.runtime.sendMessage(msg), msg);
  const source = await context.newPage();
  await source.goto(origin);
  await source.locator("#dynamic").click();
  await source.waitForTimeout(600);
  const list = await control.evaluate(async (origin) => {
    const tabs = await chrome.tabs.query({ url: origin + "/*" });
    return chrome.runtime.sendMessage({ type: "list", tabId: tabs[0].id });
  }, origin);
  assert(list.media.some((x) => x.url.includes("no-extension")));
  assert(list.media.some((x) => x.url.includes("dynamic")));
  assert(list.media.some((x) => x.url.includes("iframe")));
  console.log("PASS discovery: direct, no-extension, dynamic, iframe");
  mkdirSync("test-results", { recursive: true });
  await control.screenshot({ path: "test-results/tasks-empty.png" });
  const slowMedia = {
    id: "slow",
    tabId: 1,
    title: "取消测试",
    url: origin + "/slow",
    kind: "file",
  };
  const a = await rpc({
    type: "start",
    media: slowMedia,
    filename: "取消正在执行的任务",
  });
  const b = await rpc({
    type: "start",
    media: slowMedia,
    filename: "取消排队任务",
  });
  await rpc({ type: "cancel", id: b.id });
  await control.waitForTimeout(400);
  await rpc({ type: "cancel", id: a.id });
  for (let n = 0; n < 30; n++) {
    const all = await rpc({ type: "jobs" });
    if (all.find((j) => j.id === a.id)?.state === "cancelled") break;
    await control.waitForTimeout(200);
  }
  const cancelled = await rpc({ type: "jobs" });
  assert.equal(cancelled.find((j) => j.id === a.id).state, "cancelled");
  assert.equal(cancelled.find((j) => j.id === b.id).state, "cancelled");
  console.log("PASS cancellation: running and queued");
  const c = await rpc({
    type: "start",
    media: slowMedia,
    filename: "后台恢复测试",
  });
  await control.waitForTimeout(400);
  const worker = context
    .serviceWorkers()
    .find((w) => w.url().endsWith("/background.js"));
  assert(worker);
  const pageCDP = await context.newCDPSession(control);
  let versionId;
  pageCDP.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    for (const v of versions)
      if (v.scriptURL === worker.url()) versionId = v.versionId;
  });
  await pageCDP.send("ServiceWorker.enable");
  await control.waitForTimeout(200);
  assert(versionId);
  await pageCDP.send("ServiceWorker.stopWorker", { versionId });
  await control.close();
  const reopened = await context.newPage();
  await reopened.goto(`chrome-extension://${id}/tasks.html`);
  control = reopened;
  for (let n = 0; n < 60; n++) {
    const j = (await rpc({ type: "jobs" })).find((j) => j.id === c.id);
    if (j.state === "complete") break;
    await control.waitForTimeout(200);
  }
  assert.equal(
    (await rpc({ type: "jobs" })).find((j) => j.id === c.id).state,
    "complete",
  );
  console.log("PASS closed UI + terminated service worker: task completes");
  async function run(path, kind, expected = "complete", quality = 0) {
    const url = `${origin}/${path}`;
    const inspection = await rpc({ type: "inspect", url, kind });
    assert(!inspection.error, inspection.error);
    const video = inspection.videos[quality];
    const audio = inspection.audios.find(
      (x) => !video.audioGroup || x.audioGroup === video.audioGroup,
    );
    const media = { id: path, tabId: 1, title: path, url, kind };
    const name = path.replaceAll("/", "-");
    const job = await rpc({
      type: "start",
      media,
      filename: name,
      video,
      audio,
    });
    assert(!job.error, job.error);
    let result;
    for (let n = 0; n < 120; n++) {
      await control.waitForTimeout(500);
      result = (await rpc({ type: "jobs" })).find((x) => x.id === job.id);
      if (!["queued", "running", "saving"].includes(result.state)) break;
    }
    assert.equal(result.state, expected, JSON.stringify(result));
    if (expected === "complete") {
      const info = await control.evaluate(
        (id) => chrome.downloads.search({ id }),
        result.downloadId,
      );
      const output = info[0].filename;
      const check = spawnSync(
        ffmpeg.path,
        ["-hide_banner", "-i", output, "-f", "null", "-"],
        { encoding: "utf8" },
      );
      assert.equal(check.status, 0, check.stderr);
      assert(check.stderr.includes("Video:"), check.stderr);
      assert(check.stderr.includes("Audio:"), check.stderr);
      assert(/Duration: 00:00:06/.test(check.stderr), check.stderr);
      assert(
        /frame=\s*150\b/.test(check.stderr) || path.endsWith("webm"),
        check.stderr,
      );
      console.log("PASS download/decode:", path);
      return output;
    }
    console.log("PASS expected failure:", path, result.error);
    return result;
  }
  await run("media/sample.mp4", "file");
  await run("no-extension", "file");
  await run("no-range", "file");
  await run("retry", "file");
  await run("media/master.m3u8", "hls");
  await run("media/offset.m3u8", "hls");
  await run("media/master.m3u8", "hls", "complete", 1);
  await run("media/separate.m3u8", "hls");
  await run("media/encrypted.m3u8", "hls");
  await run("media/range.m3u8", "hls");
  await run("media/sample.mpd", "dash");
  await run("media/list.mpd", "dash");
  await run("media/duration.mpd", "dash");
  await run("media/sample.webm", "file");
  await run("media/unsupported.mkv", "file", "failed");
  await run("media/bad-init.m3u8", "hls", "failed");
  await run("forbidden", "file", "failed");
  await run("expired", "file", "failed");
  await source.evaluate(() =>
    fetch("/media/master.m3u8").then((r) => r.text()),
  );
  await source.bringToFront();
  const sourceTabId = await control.evaluate(
    async (origin) => (await chrome.tabs.query({ url: origin + "/" }))[0].id,
    origin,
  );
  await source.evaluate(() =>
    document
      .querySelector("video")
      .dispatchEvent(new Event("encrypted", { bubbles: true })),
  );
  await source.waitForTimeout(200);
  const protectedMedia = (
    await rpc({ type: "list", tabId: sourceTabId })
  ).media.find((m) => m.url.endsWith("/media/sample.mp4"));
  assert(protectedMedia.protected);
  const rejected = await rpc({
    type: "start",
    media: { ...protectedMedia, protected: false },
    filename: "受保护视频",
  });
  assert(rejected.error.includes("DRM"));
  console.log(
    "PASS protected media: encrypted-event flag and stale-UI download rejected",
  );
  const popup = await context.newPage();
  // Opening the popup HTML as a test tab makes that tab active; emulate the
  // tab selection of Chrome's toolbar popup while using all real extension APIs.
  await popup.addInitScript((tabId) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (options) =>
      options.active ? Promise.resolve([{ id: tabId }]) : query(options);
  }, sourceTabId);
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const hlsCard = popup.locator(
    '.media-list .download-card[data-media-url$="master.m3u8"]',
  );
  await hlsCard
    .getByRole("button", { name: "下载 MP4", exact: true })
    .waitFor();
  await hlsCard.locator("summary").click();
  await hlsCard.getByLabel("文件名").fill("界面操作测试");
  await hlsCard.getByLabel("清晰度").selectOption({ index: 1 });
  await popup.locator("body").screenshot({ path: "test-results/popup.png" });
  await hlsCard.getByRole("button", { name: "下载 MP4", exact: true }).click();
  await popup.close();
  for (let n = 0; n < 60; n++) {
    const j = (await rpc({ type: "jobs" })).find(
      (j) => j.filename === "界面操作测试.mp4",
    );
    if (j?.state === "complete") break;
    await control.waitForTimeout(200);
  }
  assert.equal(
    (await rpc({ type: "jobs" })).find((j) => j.filename === "界面操作测试.mp4")
      ?.state,
    "complete",
  );
  console.log("PASS popup UI: quality, rename, download, close popup");
  await control.screenshot({ path: "test-results/tasks.png", fullPage: true });
  writeFileSync(
    "test-results/browser.json",
    JSON.stringify({ jobs: await rpc({ type: "jobs" }), errors }, null, 2),
  );
  const interruptedA = await rpc({
    type: "start",
    media: slowMedia,
    filename: "重启中断测试",
  });
  const interruptedB = await rpc({
    type: "start",
    media: slowMedia,
    filename: "重启排队测试",
  });
  await control.waitForTimeout(300);
  await context.close();
  context = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--enable-extension-targets"],
  });
  const restartCDP = await context.browser().newBrowserCDPSession();
  // CDP-loaded extensions are temporary in Chrome; register again after restart.
  await restartCDP.send("Extensions.loadUnpacked", { path: resolve("dist") });
  control = await context.newPage();
  await control.goto(`chrome-extension://${id}/tasks.html`);
  await control.waitForTimeout(1000);
  const restarted = await rpc({ type: "jobs" });
  assert.equal(
    restarted.find((j) => j.id === interruptedA.id).state,
    "interrupted",
  );
  assert.equal(
    restarted.find((j) => j.id === interruptedB.id).state,
    "interrupted",
  );
  const temporary = await control.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const [name] of root.entries()) names.push(name);
    return names;
  });
  assert.deepEqual(temporary, []);
  console.log(
    "PASS browser restart: unfinished jobs interrupted and temporary files cleaned",
  );
  assert.deepEqual(errors, []);
  console.log("Browser acceptance passed");
} finally {
  writeFileSync(
    "test-results/page-errors.json",
    JSON.stringify(errors, null, 2),
  );
  await context?.close();
  server.kill();
  rmSync(profile, { recursive: true, force: true });
}
