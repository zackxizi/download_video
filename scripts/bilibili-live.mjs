import { spawnSync } from "node:child_process";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { chromium } from "@playwright/test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const dir = await mkdtemp(join(tmpdir(), "video-bili-"));
let browser;
try {
  browser = await chromium.launchPersistentContext(dir, {
    executablePath:
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--enable-extension-targets"],
  });
  const cdp = await browser.browser().newBrowserCDPSession();
  const { id } = await cdp.send("Extensions.loadUnpacked", {
    path: resolve("dist"),
  });
  const control = await browser.newPage();
  await control.goto(`chrome-extension://${id}/tasks.html`);
  const source = await browser.newPage();
  source.on("response", async (r) => {
    const u = new URL(r.url());
    if (u.pathname.includes("playurl")) {
      try {
        const j = await r.json(),
          d = j?.data ?? j?.result;
        console.log(
          "playurl",
          u.hostname,
          u.pathname,
          r.status(),
          j.code,
          Object.keys(d || {}),
          d?.dash?.video?.length,
          d?.dash?.audio?.length,
        );
      } catch {
        console.log("playurl non-JSON", u.hostname, u.pathname, r.status());
      }
    }
  });
  await source.goto("https://www.bilibili.com/video/BV1u1pq62EMv/", {
    waitUntil: "domcontentloaded",
    timeout: 25000,
  });
  console.log("title", await source.title());
  const tabId = await control.evaluate(
    async () =>
      (
        await chrome.tabs.query({
          url: "https://www.bilibili.com/video/BV1u1pq62EMv/*",
        })
      )[0]?.id,
  );
  if (!tabId) throw new Error("missing tab");
  const call = (m) => control.evaluate((m) => chrome.runtime.sendMessage(m), m);
  const list = () => call({ type: "list", tabId });
  let item;
  for (let i = 0; i < 20; i++) {
    const found = await list();
    item = found?.media?.find((m) => m.kind === "bilibili");
    if (item) break;
    if (i === 3)
      await source
        .locator("video")
        .first()
        .evaluate((el) => {
          el.muted = true;
          el.play().catch(() => {});
        })
        .catch(() => {});
    await source.waitForTimeout(500);
  }
  if (!item) {
    console.log(
      "items",
      (await list())?.media?.map((m) => m.kind),
    );
    throw new Error("B站条目未出现");
  }
  console.log(
    "discovered",
    item.inspection.videos.map((x) => x.label),
    item.inspection.audios.map((x) => x.label),
  );
  await mkdir(resolve("test-results/bilibili"), { recursive: true });
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: resolve("test-results/bilibili"),
  });
  const popup = await browser.newPage();
  await popup.addInitScript((tabId) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (options) =>
      options.active ? Promise.resolve([{ id: tabId }]) : query(options);
  }, tabId);
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const card = popup.locator(".card").filter({ hasText: "B 站" });
  await card
    .getByRole("button", { name: "下载 MP4", exact: true })
    .waitFor({ timeout: 10000 });
  if (await popup.getByText("BLOB", { exact: true }).count())
    throw new Error("still shows blob");
  await card.getByLabel("文件名").fill("BV1u1pq62EMv-当前分P");
  await card.getByRole("button", { name: "下载 MP4", exact: true }).click();
  await card
    .getByRole("button", { name: "已加入下载任务", exact: true })
    .waitFor();
  await popup.close();
  let job;
  let phase;
  for (let i = 0; i < 480; i++) {
    job = (await call({ type: "jobs" })).find(
      (j) => j.media.kind === "bilibili",
    );
    if (job && phase !== job.phase) {
      phase = job.phase;
      console.log("phase", phase);
    }
    if (job && ["complete", "failed", "cancelled"].includes(job.state)) break;
    await control.waitForTimeout(500);
  }
  if (job?.state !== "complete")
    throw new Error("job: " + job?.state + " " + job?.error);
  const [download] = await control.evaluate(
    (id) => chrome.downloads.search({ id }),
    job.downloadId,
  );
  console.log("file", download.filename, (await stat(download.filename)).size);
  for (const start of [0, 600]) {
    const check = spawnSync(
      ffmpeg.path,
      [
        "-hide_banner",
        "-ss",
        String(start),
        "-i",
        download.filename,
        "-t",
        "0.25",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf8" },
    );
    if (
      check.status !== 0 ||
      !check.stderr.includes("Video:") ||
      !check.stderr.includes("Audio:") ||
      !/frame=\s*[1-9]\d*/.test(check.stderr)
    )
      throw new Error(check.stderr);
    console.log(
      "decoded",
      start,
      check.stderr
        .split("\n")
        .filter((x) => /Duration:|Stream #0:[01].*(Video:|Audio:)/.test(x))
        .slice(0, 3),
    );
  }
} finally {
  await browser?.close();
  await rm(dir, { recursive: true, force: true });
}
