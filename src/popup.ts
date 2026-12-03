import { app, el, button, send, notice } from "./ui";
import type { Media, Inspection, Job } from "./types";
const active = (j: Job) => ["queued", "running", "saving"].includes(j.state);
let tabId = -1,
  windowId = -1,
  revision = 0;
let jobs: Job[] = [];
const mediaCards = new Map<string, { card: HTMLElement; signature: string }>();
const jobCards = new Map<string, { card: HTMLElement; signature: string }>();
const header = el("header", "", "panel-header");
header.append(el("strong", "网页视频下载器"), el("span", "MP4", "tag"));
const available = el("div", "", "media-list");
const running = el("div", "", "running-list");
const history = el("details", "", "history");
history.open = true;
const historyTitle = el("summary", "已完成 / 已结束");
const finished = el("div");
history.append(historyTitle, finished);
const empty = el("p", "尚未发现视频，请先播放视频或重新扫描。", "empty");
const footer = el("footer", "", "panel-footer");
const scan = button("重新扫描", async () => {
  scan.disabled = true;
  try {
    await send({ type: "scan", tabId });
    await refreshMedia();
  } finally {
    scan.disabled = false;
  }
});
footer.append(
  scan,
  button("清除已结束", () => send({ type: "clear-finished" })),
);
if (!document.body.classList.contains("sidepanel")) {
  footer.append(
    button("侧边栏", () => {
      if (!chrome.sidePanel?.open) {
        const declared = chrome.runtime
          .getManifest()
          .permissions?.includes("sidePanel");
        throw new Error(
          declared
            ? "当前浏览器未提供侧边栏接口。请更新浏览器并重新加载扩展。"
            : "扩展仍使用旧权限：请先取消或等待当前下载完成，再到扩展管理页点击「重新加载」，然后重新打开此面板。无需重新安装。日常下载不会打开新标签页。",
        );
      }
      // Invoke directly in the click handler, before any asynchronous work.
      return chrome.sidePanel.open({ windowId }).then(() => {
        if (!document.body.classList.contains("tasks")) window.close();
      });
    }),
  );
}
const hint = el(
  "p",
  "关闭面板后继续下载 · 关闭浏览器会中断未完成任务",
  "panel-hint",
);
app.replaceChildren(header, running, available, empty, history, hint, footer);
function shell(m: Media, title: string) {
  const card = el("section", "", "download-card");
  card.dataset.mediaUrl = m.url;
  const cover = el("div", "视频", "cover");
  if (m.poster && /^https?:\/\//.test(m.poster)) {
    const img = el("img");
    img.src = m.poster;
    img.alt = "视频封面";
    img.referrerPolicy = "no-referrer";
    img.onerror = () => img.remove();
    cover.append(img);
  }
  const body = el("div", "", "card-body");
  const heading = el("h2", title);
  heading.title = title;
  let source = "视频";
  try {
    source = new URL(m.pageUrl || m.url).hostname;
  } catch {}
  body.append(
    heading,
    el(
      "p",
      `${m.kind === "file" ? "HTTP" : m.kind.toUpperCase()} · ${source}`,
      "source",
    ),
  );
  card.append(cover, body);
  return { card, body };
}
function mediaCard(m: Media) {
  const { card, body } = shell(m, m.title || "视频");
  const status = el("p", "正在检查视频…", "muted");
  body.append(status);
  if (m.protected || m.kind === "blob") {
    status.textContent = m.protected
      ? "受 DRM 保护，无法下载"
      : "请播放视频以识别底层资源";
    return card;
  }
  void send({ type: "inspect", url: m.url, kind: m.kind, tabId: m.tabId })
    .then((data: Inspection) => {
      if (!card.isConnected) return;
      status.textContent = "无损封装 · 大小未知";
      const options = el("details", "", "options");
      options.append(el("summary", "文件名与音轨"));
      const name = el("textarea");
      name.rows = 2;
      name.value = m.title || "视频";
      name.setAttribute("aria-label", "文件名");
      const audio = el("select");
      audio.setAttribute("aria-label", "音轨");
      const quality = el("select");
      quality.setAttribute("aria-label", "清晰度");
      for (const v of data.videos) {
        const o = el("option", v.label);
        o.value = v.id;
        quality.append(o);
      }
      function populateAudio() {
        const v = data.videos.find((v) => v.id === quality.value);
        const choices = data.audios.filter(
          (a) => !v?.audioGroup || a.audioGroup === v.audioGroup,
        );
        audio.replaceChildren();
        for (const a of choices) {
          const o = el("option", a.label);
          o.value = a.id;
          audio.append(o);
        }
        if (!choices.length) {
          const o = el("option", "原视频音轨（如有）");
          o.value = "";
          audio.append(o);
        }
        const def = choices.find((a) => a.default);
        if (def) audio.value = def.id;
        audio.disabled = !choices.length;
      }
      populateAudio();
      quality.onchange = populateAudio;
      options.append(el("label", "文件名"), name, el("label", "音轨"), audio);
      const actions = el("div", "", "card-actions");
      const download = button(
        "下载 MP4",
        async () => {
          download.disabled = true;
          try {
            await send({
              type: "start",
              media: m,
              filename: name.value.replace(/[\r\n]+/g, " "),
              video: data.videos.find((v) => v.id === quality.value),
              audio: data.audios.find((a) => a.id === audio.value),
            });
            await refreshJobs();
          } catch (e) {
            download.disabled = false;
            throw e;
          }
        },
        "primary",
      );
      actions.append(quality, download);
      body.append(options, actions);
    })
    .catch((e) => {
      status.textContent = e.message;
      status.className = "notice";
    });
  return card;
}
function jobCard(job: Job) {
  const { card, body } = shell(job.media, job.filename);
  const line = el("div", "", "row");
  line.append(
    el("span", job.phase),
    el("span", `${Math.round(job.progress * 100)}%`, "percentage"),
  );
  body.append(line);
  if (active(job)) {
    const progress = el("progress");
    progress.max = 1;
    progress.value = job.progress;
    progress.setAttribute("aria-label", "下载进度");
    body.append(progress);
  }
  if (job.error) body.append(el("p", job.error, "notice"));
  const actions = el("div", "", "card-actions");
  if (active(job))
    actions.append(
      button("取消下载", () => send({ type: "cancel", id: job.id })),
    );
  else {
    actions.append(
      button("重新下载", async () => {
        const inspection: Inspection = await send({
          type: "inspect",
          url: job.media.url,
          kind: job.media.kind,
          tabId: job.media.tabId,
        });
        await send({
          type: "start",
          media: job.media,
          filename: job.filename,
          video:
            inspection.videos.find((v) => v.id === job.video?.id) ||
            inspection.videos[0],
          audio:
            inspection.audios.find((a) => a.id === job.audio?.id) ||
            inspection.audios.find((a) => a.default) ||
            inspection.audios[0],
        });
      }),
    );
    if (job.state === "complete" && job.downloadId !== undefined)
      actions.append(
        button("在文件夹中显示", () => chrome.downloads.show(job.downloadId!)),
      );
    actions.append(
      button("移除记录", () => send({ type: "remove-job", id: job.id })),
    );
  }
  body.append(actions);
  return card;
}
function updateVisibility() {
  for (const [id, entry] of mediaCards)
    entry.card.hidden = jobs.some((j) => active(j) && j.media.id === id);
  empty.hidden =
    [...mediaCards.values()].some((e) => !e.card.hidden) || jobs.some(active);
  history.hidden = !jobs.some((j) => !active(j));
  historyTitle.textContent = `已完成 / 已结束（${jobs.filter((j) => !active(j)).length}）`;
}
let jobsRevision = 0;
async function refreshJobs() {
  const version = ++jobsRevision;
  const all: Job[] = await send({ type: "jobs" });
  await Promise.all(
    all
      .filter((j) => j.state === "saving" && j.downloadId !== undefined)
      .map(async (j) => {
        const [d] = await chrome.downloads.search({ id: j.downloadId! });
        if (d?.totalBytes > 0)
          j.progress =
            j.progress >= 0.98
              ? 0.98 + (0.02 * d.bytesReceived) / d.totalBytes
              : d.bytesReceived / d.totalBytes;
      }),
  );
  if (version !== jobsRevision) return;
  jobs = all;
  for (const [id, entry] of jobCards)
    if (!all.some((j) => j.id === id)) {
      entry.card.remove();
      jobCards.delete(id);
    }
  for (const job of [...all].reverse()) {
    const signature = JSON.stringify(job);
    let entry = jobCards.get(job.id);
    if (!entry || entry.signature !== signature) {
      const card = jobCard(job);
      entry?.card.replaceWith(card);
      entry = { card, signature };
      jobCards.set(job.id, entry);
    }
    (active(job) ? running : finished).append(entry.card);
  }
  updateVisibility();
}
async function refreshMedia() {
  const version = ++revision,
    sourceId = tabId;
  const result =
    sourceId >= 0
      ? await send({ type: "list", tabId: sourceId })
      : { media: [] };
  if (version !== revision || tabId !== sourceId) return;
  const media: Media[] = result.media;
  for (const [id, entry] of mediaCards)
    if (!media.some((m) => m.id === id)) {
      entry.card.remove();
      mediaCards.delete(id);
    }
  for (const m of media) {
    const signature = JSON.stringify(m);
    let entry = mediaCards.get(m.id);
    if (!entry || signature !== entry.signature) {
      const card = mediaCard(m);
      entry?.card.replaceWith(card);
      entry = { card, signature };
      mediaCards.set(m.id, entry);
    }
    available.append(entry.card);
  }
  updateVisibility();
}
async function selectTab() {
  const tabs = await chrome.tabs.query({ active: true, windowId });
  const next = tabs[0]?.id ?? -1;
  if (next !== tabId) {
    revision++;
    available.replaceChildren();
    mediaCards.clear();
  }
  tabId = next;
  await refreshMedia();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.jobs) void refreshJobs().catch(notice);
  if (area === "session" && changes[`media:${tabId}`])
    void refreshMedia().catch(notice);
});
chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId === windowId) void selectTab().catch(notice);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id === tabId && (change.url || change.status))
    void refreshMedia().catch(notice);
});
void chrome.windows
  .getCurrent()
  .then(async (w) => {
    windowId = w.id!;
    await Promise.all([selectTab(), refreshJobs()]);
  })
  .catch(notice);
setInterval(() => {
  if (document.visibilityState === "visible") void refreshJobs().catch(notice);
}, 1000);
