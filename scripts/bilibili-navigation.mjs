import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { chromium } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const live = process.argv.includes("--live");
const id1 = "BV1u1pq62EMv";
const id2 = "BV1otherTest";
const base = "https://www.bilibili.com";
const url = `${base}/video/${id1}/`;
const cid1 = "42702340502",
  cid7 = "42702802252";
const profile = await mkdtemp(join(tmpdir(), "video-bili-nav-"));
let browser;
try {
  browser = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--enable-unsafe-extension-debugging", "--enable-extension-targets"],
  });
  const session = await browser.browser().newBrowserCDPSession();
  const { id } = await session.send("Extensions.loadUnpacked", {
    path: resolve("dist"),
  });
  const source = await browser.newPage();
  const control = await browser.newPage();
  await control.goto(`chrome-extension://${id}/tasks.html`);
  const calls = [];
  if (!live) {
    await source.route(`${base}/video/**`, async (r) =>
      r.fulfill({
        contentType: "text/html",
        body: `<script>
        window.__INITIAL_STATE__={videoData:{bvid:"${id1}",aid:1,pages:[{page:1,cid:${cid1}},{page:2,cid:102},{page:7,cid:${cid7}}]}};
        window.__playinfo__=${JSON.stringify(play(cid1))};
      </script><video></video><script>document.querySelector("video").src=URL.createObjectURL(new MediaSource());</script>`,
      }),
    );
    await source.route("https://api.bilibili.com/**", async (r) => {
      const u = new URL(r.request().url());
      const cid = u.searchParams.get("cid");
      calls.push(cid || u.pathname);
      if (cid === cid7)
        await new Promise((resolve) => setTimeout(resolve, 950));
      await r.fulfill({
        headers: {
          "access-control-allow-origin": base,
          "access-control-allow-credentials": "true",
        },
        json: cid
          ? play(cid)
          : {
              code: 0,
              data: { bvid: id2, aid: 2, pages: [{ page: 1, cid: 201 }] },
            },
      });
    });
  }
  function play(cid) {
    const track = (audio) => ({
      id: audio ? 30216 : 32,
      height: 480,
      baseUrl: `https://fixture.bilivideo.com/upgcxcode/${cid}/${cid}-1-${audio ? 30216 : 100023}.m4s`,
      codecs: audio ? "mp4a.40.2" : "avc1.640033",
    });
    return {
      code: 0,
      data: { dash: { video: [track(false)], audio: [track(true)] } },
    };
  }
  await source.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
  const tabId = await control.evaluate(
    async () =>
      (await chrome.tabs.query({ url: "https://www.bilibili.com/video/*" }))[0]
        .id,
  );
  const rpc = (msg) =>
    control.evaluate((msg) => chrome.runtime.sendMessage(msg), {
      tabId,
      ...msg,
    });
  const popup = await browser.newPage();
  await popup.addInitScript((tabId) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (options) =>
      options.active ? Promise.resolve([{ id: tabId }]) : query(options);
  }, tabId);
  await popup.goto(`chrome-extension://${id}/popup.html`);
  const rescan = async () => {
    await popup.getByRole("button", { name: "重新扫描" }).click();
    await popup
      .getByRole("button", { name: "重新扫描" })
      .waitFor({ timeout: 12000 });
    await popup
      .getByRole("button", { name: "下载 MP4" })
      .waitFor({ timeout: 12000 })
      .catch((e) => {
        console.log("scan failed", calls, source.url());
        throw e;
      });
    const result = await rpc({ type: "list" });
    assert(!result.error, result.error);
    return result.media.find((m) => m.kind === "bilibili");
  };
  const check = (item, cid) => {
    assert(item, "B 站条目缺失");
    for (const group of [item.inspection.videos, item.inspection.audios]) {
      assert(group.length);
      assert(
        new URL(group[0].segments[0].url).pathname.includes(cid),
        "轨道没有匹配当前 CID",
      );
    }
  };
  check(await rescan(), cid1);
  await source.evaluate(() => (window.sameDocumentProbe = true));
  if (live) {
    // Wait until the real player has applied its initial URL before simulating the switch.
    await source.waitForFunction(
      () =>
        [...document.querySelectorAll("video")].some((v) =>
          v.currentSrc.startsWith("blob:"),
        ),
      { timeout: 15000 },
    );
    await source.waitForTimeout(1000);
    // Exercise the same-document URL change on the real page and its live APIs.
    await source.evaluate(() => history.pushState({}, "", "?p=7"));
  } else {
    // The player fetches the upcoming part before changing the address.
    await source.evaluate(async (bvid) => {
      const request = new XMLHttpRequest();
      request.open(
        "GET",
        `https://api.bilibili.com/x/player/wbi/playurl?bvid=${bvid}&cid=102`,
      );
      await new Promise((resolve, reject) => {
        request.onload = resolve;
        request.onerror = reject;
        request.send();
      });
    }, id1);
    check(
      (await rpc({ type: "list" })).media.find((m) => m.kind === "bilibili"),
      cid1,
    );
    await source.evaluate(() => history.pushState({}, "", "?p=2"));
    check(await rescan(), "102");
    assert.equal(
      calls.filter((x) => x === "102").length,
      1,
      "应重用提前收到的轨道",
    );
    await source.evaluate(() => history.pushState({}, "", "?p=7"));
  }
  assert(
    await source.evaluate(() => window.sameDocumentProbe),
    "测试不应刷新视频页",
  );
  const part7 = await rescan();
  assert.equal(part7.url, url + "?p=7");
  check(part7, cid7);
  if (!live) {
    assert(calls.includes(cid7), "缓存未命中时应主动查询");
    await source.evaluate(
      (id) => history.pushState({}, "", `/video/${id}/`),
      id2,
    );
    check(await rescan(), "201");
    assert(calls.includes("/x/web-interface/view"));
  }
  if (live && process.argv.includes("--download")) {
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: profile,
    });
    await popup.getByRole("button", { name: "下载 MP4" }).click();
    let job;
    for (let i = 0; i < 180; i++) {
      job = (await rpc({ type: "jobs" })).find(
        (j) => j.media.url === part7.url,
      );
      if (job && ["complete", "failed", "cancelled"].includes(job.state)) break;
      await control.waitForTimeout(500);
    }
    assert.equal(job?.state, "complete", job?.error);
    const [file] = await control.evaluate(
      (id) => chrome.downloads.search({ id }),
      job.downloadId,
    );
    const decoded = spawnSync(
      ffmpeg.path,
      [
        "-hide_banner",
        "-ss",
        "30",
        "-i",
        file.filename,
        "-t",
        "0.25",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf8" },
    );
    assert.equal(decoded.status, 0, decoded.stderr);
    assert(
      decoded.stderr.includes("Audio:") &&
        /frame=\s*[1-9]/.test(decoded.stderr),
      decoded.stderr,
    );
    console.log("PASS P7 MP4 下载完成，画面和音频可解码");
  }
  console.log(
    live
      ? "PASS 原视频页面模拟站内切换到 P7，未刷新并识别正确音视频"
      : "PASS 站内切换：预加载、主动补查、跨投稿与弹窗等待",
  );
} finally {
  await browser?.close();
  await rm(profile, { recursive: true, force: true });
}
