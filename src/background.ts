import { biliPage, biliInspection, biliTrackUrl } from "./bilibili";
import { classify, filename } from "./types";
import type { Media, Job } from "./types";
let creating: Promise<void> | null = null;
let pumping = false;
let recovery: Promise<void> = Promise.resolve();
async function engine() {
  if (!creating)
    creating = (async () => {
      if (!(await chrome.offscreen.hasDocument()))
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: [
            chrome.offscreen.Reason.WORKERS,
            chrome.offscreen.Reason.BLOBS,
          ],
          justification: "在浏览器内下载并合并视频、创建下载文件地址",
        });
      // A document can exist before its module has installed the message listener.
      for (let i = 0; i < 100; i++) {
        try {
          const result = await chrome.runtime.sendMessage({
            target: "offscreen",
            type: "ping",
          });
          if (result?.ok) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("视频处理页面未能启动，请重新加载插件");
    })().finally(() => (creating = null));
  await creating;
}
async function rpc(msg: object) {
  await engine();
  return chrome.runtime.sendMessage({ target: "offscreen", ...msg });
}
const mediaKey = (id: number) => `media:${id}`;
async function mediaFor(id: number): Promise<Media[]> {
  return (
    ((await chrome.storage.session.get(mediaKey(id)))[
      mediaKey(id)
    ] as Media[]) || []
  );
}
async function jobs(): Promise<Job[]> {
  return ((await chrome.storage.local.get("jobs")).jobs as Job[]) || [];
}
let lock = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = lock.then(fn);
  lock = next.then(
    () => {},
    () => {},
  );
  return next;
}
async function update(id: string, patch: Partial<Job>) {
  return serial(async () => {
    const all = await jobs();
    const j = all.find((x) => x.id === id);
    if (j) {
      if (patch.progress !== undefined)
        patch.progress = Math.max(j.progress, patch.progress);
      Object.assign(j, patch);
      await chrome.storage.local.set({ jobs: all });
    }
    return j;
  });
}
async function found(
  tabId: number,
  url: string,
  title: string,
  mime = "",
  metadata: Partial<Media> = {},
) {
  const kind = classify(url, mime);
  if (tabId < 0 || !kind) return;
  await serial(async () => {
    const list = await mediaFor(tabId);
    const previous = list.find((x) => x.url === url);
    if (previous) {
      if (!metadata.poster && !metadata.pageUrl) return;
      Object.assign(previous, metadata);
    } else
      list.push({
        id: crypto.randomUUID(),
        tabId,
        url,
        title,
        kind,
        ...metadata,
      });
    const kept = list.slice(-200);
    await chrome.storage.session.set({ [mediaKey(tabId)]: kept });
    await chrome.action.setBadgeText({ tabId, text: String(kept.length) });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#3266db" });
  });
}
const biliRuleIds = Array.from({ length: 8 }, (_, i) => 8100 + i);
async function biliReferer(job?: Job) {
  const urls = job
    ? [
        ...new Set(
          [job.video, job.audio]
            .flatMap((choice) =>
              (choice?.segments || []).flatMap((segment) => [
                segment.url,
                ...(segment.backups || []),
              ]),
            )
            .map(biliTrackUrl)
            .filter((url): url is string => !!url),
        ),
      ]
    : [];
  const api = chrome.declarativeNetRequest;
  await api.updateSessionRules({
    removeRuleIds: biliRuleIds,
    addRules: urls.slice(0, biliRuleIds.length).map((url, i) => ({
      id: biliRuleIds[i],
      action: {
        type: api.RuleActionType.MODIFY_HEADERS,
        requestHeaders: [
          {
            header: "Referer",
            operation: api.HeaderOperation.SET,
            value: "https://www.bilibili.com/",
          },
        ],
      },
      condition: {
        urlFilter: "|" + url + "|",
        isUrlFilterCaseSensitive: true,
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: [api.ResourceType.XMLHTTPREQUEST],
      },
    })),
  });
}
async function pump() {
  if (pumping) return;
  pumping = true;
  let claimed: Job | undefined;
  try {
    if ((await chrome.storage.session.get("engineActive")).engineActive) return;
    const all = await jobs();
    if (all.some((j) => j.state === "running")) return;
    const next = all.find((j) => j.state === "queued");
    if (!next) return;
    claimed = next;
    await update(next.id, { state: "running", phase: "准备下载" });
    if (next.media.kind === "file" && /\.mp4(?:\?|$)/i.test(next.media.url)) {
      try {
        const downloadId = await chrome.downloads.download({
          url: next.media.url,
          filename: next.filename,
          conflictAction: "uniquify",
        });
        await trackDownload(next.id, downloadId, 0);
      } catch (e) {
        await update(next.id, { state: "failed", error: String(e) });
      }
      queueMicrotask(() => void pump());
    } else {
      await chrome.storage.session.set({ engineActive: next.id });
      if (next.media.kind === "bilibili") await biliReferer(next);
      const result = await rpc({ type: "run", job: next });
      if (result?.error) {
        await chrome.storage.session.remove("engineActive");
        throw new Error(result.error);
      }
    }
  } catch (e) {
    if (claimed?.media.kind === "bilibili")
      await biliReferer().catch(console.error);
    if (claimed)
      await update(claimed.id, {
        state: "failed",
        phase: "下载失败",
        error: String(e),
      });
    await chrome.storage.session.remove("engineActive");
    queueMicrotask(() => void pump());
  } finally {
    pumping = false;
  }
}
async function handle(msg: any, sender: chrome.runtime.MessageSender) {
  if (
    msg.type?.startsWith("engine-") &&
    sender.url !== chrome.runtime.getURL("offscreen.html")
  )
    throw new Error("无效任务来源");
  switch (msg.type) {
    case "found":
      if (sender.tab?.id !== undefined)
        await found(
          sender.tab.id,
          msg.url,
          msg.title || sender.tab.title || "视频",
          "",
          {
            poster:
              typeof msg.poster === "string" && /^https?:\/\//.test(msg.poster)
                ? msg.poster
                : undefined,
            pageUrl: sender.tab.url,
          },
        );
      return { ok: true };
    case "bili-found": {
      const tabId = sender.tab?.id;
      const page = biliPage(msg.url);
      const inspection = biliInspection(msg.tracks);
      if (
        tabId === undefined ||
        sender.frameId !== 0 ||
        !page ||
        !biliPage(sender.url || "") ||
        (sender.documentLifecycle && sender.documentLifecycle !== "active") ||
        !inspection
      )
        return {};
      return serial(async () => {
        const tab = await chrome.tabs.get(tabId);
        // sender.url can still be the document’s initial URL after pushState.
        if (page !== biliPage(tab.url || "")) return;
        const list = await mediaFor(tabId);
        const previous = list.find(
          (x) => x.kind === "bilibili" && x.url === page,
        );
        if (previous?.protected && !inspection.error) return { ok: true };
        const item: Media = {
          id: previous?.id || crypto.randomUUID(),
          tabId,
          url: page,
          title: String(msg.title || tab.title || "哔哩哔哩视频").slice(0, 500),
          kind: "bilibili",
          poster:
            typeof msg.poster === "string" && /^https?:\/\//.test(msg.poster)
              ? msg.poster
              : undefined,
          pageUrl: page,
          inspection,
          protected: !!inspection.error,
        };
        const kept = [...list.filter((x) => x.kind !== "bilibili"), item];
        await chrome.storage.session.set({ [mediaKey(tabId)]: kept });
        await chrome.action.setBadgeText({
          tabId,
          text: String(kept.filter((x) => x.kind !== "blob").length),
        });
        return { ok: true };
      });
    }
    case "protected":
      if (sender.tab?.id !== undefined) {
        const id = sender.tab.id;
        await serial(async () => {
          const list = await mediaFor(id);
          for (const item of list)
            if (item.url === msg.url) item.protected = true;
          const key = `protectedUrls:${id}`;
          const urls =
            ((await chrome.storage.session.get(key))[key] as string[]) || [];
          if (msg.url && !urls.includes(msg.url)) urls.push(msg.url);
          await chrome.storage.session.set({
            [`protected:${id}`]: true,
            [key]: urls,
            [mediaKey(id)]: list,
          });
        });
      }
      return {};
    case "list": {
      const list = await mediaFor(msg.tabId);
      const bili = list.find((x) => x.kind === "bilibili");
      const current =
        bili &&
        bili.url === biliPage((await chrome.tabs.get(msg.tabId)).url || "");
      return {
        media: list.filter((x) =>
          x.kind === "bilibili" ? current : !(current && x.kind === "blob"),
        ),
        protected:
          (await chrome.storage.session.get(`protected:${msg.tabId}`))[
            `protected:${msg.tabId}`
          ] || false,
      };
    }
    case "inspect":
      if (msg.kind === "bilibili") {
        const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
        const found =
          tab &&
          biliPage(tab.url || "") === msg.url &&
          (await mediaFor(msg.tabId)).find(
            (x) => x.kind === "bilibili" && x.url === msg.url,
          );
        if (!found || !found.inspection)
          throw new Error("请在原 B 站页面刷新并播放后，再重新下载");
        return found.inspection;
      }
      return rpc({ type: "inspect", url: msg.url, kind: msg.kind });
    case "scan": {
      const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      const frame = biliPage(tab?.url || "") ? { frameId: 0 } : undefined;
      return (
        (await chrome.tabs
          .sendMessage(msg.tabId, { type: "scan" }, frame)
          .catch(() => undefined)) || {}
      );
    }
    case "jobs":
      return jobs();
    case "clear-finished":
      await serial(async () => {
        await chrome.storage.local.set({
          jobs: (await jobs()).filter((j) =>
            ["queued", "running", "saving"].includes(j.state),
          ),
        });
      });
      return {};
    case "remove-job":
      await serial(async () => {
        await chrome.storage.local.set({
          jobs: (await jobs()).filter(
            (j) =>
              j.id !== msg.id ||
              ["queued", "running", "saving"].includes(j.state),
          ),
        });
      });
      return {};
    case "start": {
      await recovery;
      let media: Media = msg.media;
      let video = msg.video;
      let audio = msg.audio;
      if (
        !media ||
        !/^https?:\/\//i.test(media.url) ||
        !["file", "hls", "dash", "bilibili"].includes(media.kind)
      )
        throw new Error("媒体地址无效");
      if (
        media.protected ||
        (await mediaFor(media.tabId)).some(
          (item) => item.url === media.url && item.protected,
        )
      )
        throw new Error("页面已确认此视频受 DRM 保护，无法下载");
      if (media.kind === "bilibili") {
        const tab = await chrome.tabs.get(media.tabId).catch(() => null);
        const entry =
          tab && biliPage(tab.url || "") === media.url
            ? (await mediaFor(media.tabId)).find(
                (x) => x.kind === "bilibili" && x.url === media.url,
              )
            : undefined;
        if (!entry?.inspection)
          throw new Error("请在原 B 站页面刷新并播放后，再下载");
        if (
          entry.protected ||
          (await chrome.storage.session.get(`protected:${media.tabId}`))[
            `protected:${media.tabId}`
          ]
        )
          throw new Error("页面已确认此视频受 DRM 保护，无法下载");
        video = entry.inspection.videos.find((x) => x.id === video?.id);
        audio = entry.inspection.audios.find((x) => x.id === audio?.id);
        if (!video || !audio)
          throw new Error("B 站轨道已变化，请重新选择清晰度和音轨");
        const { inspection: _, ...jobMedia } = entry;
        media = jobMedia;
      }
      const job: Job = {
        id: crypto.randomUUID(),
        media,
        filename: filename(msg.filename || media.title),
        video,
        audio,
        state: "queued",
        progress: 0,
        phase: "等待下载",
      };
      await serial(async () => {
        await chrome.storage.local.set({ jobs: [...(await jobs()), job] });
      });
      void pump();
      return job;
    }
    case "cancel": {
      const j = (await jobs()).find((x) => x.id === msg.id);
      if (!j) return {};
      if (j.state === "running") await rpc({ type: "cancel", id: j.id });
      else if (j.state === "saving" && j.downloadId !== undefined)
        await chrome.downloads.cancel(j.downloadId);
      else if (j.state === "queued")
        await update(j.id, { state: "cancelled", phase: "已取消" });
      return {};
    }
    case "engine-progress":
      await update(msg.id, { progress: msg.progress, phase: msg.phase });
      return {};
    case "engine-error":
      await update(msg.id, {
        state: msg.cancelled ? "cancelled" : "failed",
        error: msg.cancelled ? undefined : msg.error,
        phase: msg.cancelled ? "已取消" : "下载失败",
      });
      return {};
    case "engine-idle":
      await biliReferer().catch(console.error);
      await chrome.storage.session.remove("engineActive");
      void pump();
      return {};
    case "engine-ready": {
      try {
        const j = (await jobs()).find((x) => x.id === msg.id);
        if (!j) throw new Error("任务不存在");
        const downloadId = await chrome.downloads.download({
          url: msg.url,
          filename: j.filename,
          conflictAction: "uniquify",
        });
        await trackDownload(msg.id, downloadId, 0.98);
      } catch (e) {
        await update(msg.id, { state: "failed", error: String(e) });
        await rpc({ type: "cleanup", id: msg.id });
      }
      return {};
    }
    case "heartbeat":
      return {};
  }
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.target === "offscreen") return;
  handle(msg, sender).then(respond, (e) =>
    respond({ error: e instanceof Error ? e.message : String(e) }),
  );
  return true;
});
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const mime =
      details.responseHeaders?.find(
        (h) => h.name.toLowerCase() === "content-type",
      )?.value || "";
    void chrome.tabs
      .get(details.tabId)
      .then((tab) =>
        found(details.tabId, details.url, tab.title || "视频", mime),
      )
      .catch(() => {});
  },
  { urls: ["http://*/*", "https://*/*"] },
  ["responseHeaders"],
);
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status === "loading")
    void serial(async () => {
      await chrome.storage.session.remove([
        mediaKey(id),
        `protected:${id}`,
        `protectedUrls:${id}`,
      ]);
      await chrome.action.setBadgeText({ tabId: id, text: "" });
    });
});
chrome.tabs.onRemoved.addListener((id) => {
  void chrome.storage.session.remove([
    mediaKey(id),
    `protected:${id}`,
    `protectedUrls:${id}`,
  ]);
});
async function settleDownload(item: chrome.downloads.DownloadItem) {
  const j = (await jobs()).find((x) => x.downloadId === item.id);
  if (
    !j ||
    ["complete", "failed", "cancelled", "interrupted"].includes(j.state)
  )
    return;
  if (item.state === "complete") {
    await update(j.id, { state: "complete", progress: 1, phase: "已完成" });
    await rpc({ type: "cleanup", id: j.id });
  } else if (item.state === "interrupted") {
    const reasons: Record<string, string> = {
      SERVER_FORBIDDEN: "服务器拒绝访问，请刷新播放后重试。",
      SERVER_UNAUTHORIZED: "请登录后刷新播放再重试。",
      SERVER_BAD_CONTENT: "服务器返回了无效的视频内容。",
      NETWORK_FAILED: "网络连接失败，请重新下载。",
      FILE_NO_SPACE: "磁盘空间不足。",
      SERVER_FAILED: "服务器暂时无法下载，请重试。",
    };
    await update(j.id, {
      state: item.error === "USER_CANCELED" ? "cancelled" : "failed",
      error:
        item.error === "USER_CANCELED"
          ? undefined
          : reasons[item.error || ""] || item.error,
      phase: item.error === "USER_CANCELED" ? "已取消" : "下载中断",
    });
    await rpc({ type: "cleanup", id: j.id });
  }
}
async function trackDownload(id: string, downloadId: number, progress: number) {
  await update(id, {
    state: "saving",
    progress,
    phase: progress ? "保存文件" : "Chrome 正在下载",
    downloadId,
  });
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (item) await settleDownload(item);
}
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state && !delta.error) return;
  void chrome.downloads
    .search({ id: delta.id })
    .then((items) => items[0] && settleDownload(items[0]));
});
async function recover() {
  await biliReferer().catch(console.error);
  await serial(async () => {
    const all = await jobs();
    for (const j of all)
      if (["queued", "running", "saving"].includes(j.state)) {
        if (j.downloadId !== undefined)
          await chrome.downloads.cancel(j.downloadId).catch(() => {});
        j.state = "interrupted";
        j.phase = "浏览器关闭或扩展重载导致中断，请重新下载";
      }
    await chrome.storage.local.set({ jobs: all });
    await chrome.storage.session.remove("engineActive");
  });
  await rpc({ type: "reset" });
}
chrome.runtime.onStartup.addListener(() => {
  recovery = recover();
  void recovery.catch(console.error);
});
chrome.runtime.onInstalled.addListener(() => {
  recovery = recover();
  void recovery.catch(console.error);
});
