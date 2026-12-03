import { chromium } from "@playwright/test";
import { resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import assert from "node:assert/strict";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
mkdirSync("test-results", { recursive: true });
const profile = mkdtempSync(resolve("test-results/large-profile-"));
const server = spawn(process.execPath, ["scripts/server.mjs"], {
  stdio: "pipe",
});
let context;
let socket;
try {
  await new Promise((resolve, reject) => {
    server.stdout.once("data", resolve);
    server.once("error", reject);
    server.once("exit", (code) => reject(new Error(`Server exited ${code}`)));
  });
  context = await chromium.launchPersistentContext(profile, {
    executablePath:
      process.env.CHROME_PATH ||
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--enable-unsafe-extension-debugging",
      "--enable-extension-targets",
      "--remote-debugging-port=0",
    ],
  });
  const cdp = await context.browser().newBrowserCDPSession();
  const { id } = await cdp.send("Extensions.loadUnpacked", {
    path: resolve("dist"),
  });
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: resolve("test-results/downloads"),
  });
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/tasks.html`);
  const rpc = (msg) =>
    page.evaluate((msg) => chrome.runtime.sendMessage(msg), msg);
  const job = await rpc({
    type: "start",
    media: {
      id: "large",
      tabId: 1,
      title: "较大文件测试",
      kind: "file",
      url: "http://127.0.0.1:8765/large",
    },
    filename: "较大文件测试",
  });
  assert(!job.error, job.error);
  const [port, browserPath] = readFileSync(
    resolve(profile, "DevToolsActivePort"),
    "utf8",
  )
    .trim()
    .split("\n");
  socket = new WebSocket(`ws://127.0.0.1:${port}${browserPath}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let messageId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const data = JSON.parse(event.data);
    if (pending.has(data.id)) {
      pending.get(data.id)(data);
      pending.delete(data.id);
    }
  });
  function raw(method, params = {}, sessionId) {
    const id = messageId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method + " worker disconnected"));
      }, 2000);
      pending.set(id, (data) => {
        clearTimeout(timer);
        data.error
          ? reject(new Error(data.error.message))
          : resolve(data.result);
      });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  let workerSession;
  let parentSession;
  const samples = [];
  let result;
  for (let n = 0; n < 600; n++) {
    if (!workerSession) {
      const { targetInfos } = await cdp.send("Target.getTargets");
      const target = targetInfos.find(
        (t) => t.type === "worker" && (t.url.includes(id) || t.url === ""),
      );
      if (target) {
        if (!parentSession && target.parentId) {
          parentSession = (
            await raw("Target.attachToTarget", {
              targetId: target.parentId,
              flatten: true,
            })
          ).sessionId;
          await raw("Runtime.enable", {}, parentSession);
          await raw(
            "Target.setAutoAttach",
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
            parentSession,
          );
        }
        try {
          workerSession = (
            await raw("Target.attachToTarget", {
              targetId: target.targetId,
              flatten: true,
            })
          ).sessionId;
          await raw("Runtime.enable", {}, workerSession);
        } catch (e) {
          workerSession = undefined;
        }
      }
    }
    if (workerSession) {
      try {
        samples.push(await raw("Runtime.getHeapUsage", {}, workerSession));
      } catch (e) {
        workerSession = undefined;
      }
    }
    result = (await rpc({ type: "jobs" })).find((j) => j.id === job.id);
    if (!["queued", "running", "saving"].includes(result.state)) break;
    await page.waitForTimeout(100);
  }
  assert.equal(result.state, "complete", JSON.stringify(result));
  assert(samples.length >= 2, "Need at least two heap samples");
  const [download] = await page.evaluate(
    (id) => chrome.downloads.search({ id }),
    result.downloadId,
  );
  for (const offset of [0, 1200, 2390]) {
    const decoded = spawnSync(
      ffmpeg.path,
      [
        "-hide_banner",
        "-ss",
        String(offset),
        "-i",
        download.filename,
        "-t",
        "0.2",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf8" },
    );
    assert.equal(decoded.status, 0, decoded.stderr);
    assert(
      decoded.stderr.includes("Video:") && decoded.stderr.includes("Audio:"),
      decoded.stderr,
    );
    assert(/frame=\s*[1-9]\d*/.test(decoded.stderr), decoded.stderr);
  }
  console.log("PASS larger-file decoding and seek at 0 / 1200 / 2390 seconds");
  const summary = {
    inputBytes: statSync("fixtures/media/large.mp4").size,
    peakHeapBytes: Math.max(...samples.map((s) => s.usedSize)),
    peakBackingBytes: Math.max(
      ...samples.map((s) => s.backingStorageSize || 0),
    ),
    samples,
    job: result,
  };
  writeFileSync("test-results/large.json", JSON.stringify(summary, null, 2));
  console.log(
    JSON.stringify({
      inputMiB: summary.inputBytes / 1024 ** 2,
      peakHeapMiB: summary.peakHeapBytes / 1024 ** 2,
      peakBackingMiB: summary.peakBackingBytes / 1024 ** 2,
      samples: samples.length,
    }),
  );
  const roots = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const [name] of root.entries()) names.push(name);
    return names;
  });
  assert(
    !roots.includes(job.id),
    "Completed job must release its temporary files",
  );
  console.log("PASS larger-file remux and OPFS cleanup");
} finally {
  socket?.close();
  await context?.close();
  server.kill();
  rmSync(profile, { recursive: true, force: true });
}
