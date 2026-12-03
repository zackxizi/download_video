import { inspect } from "./manifests";
import { humanError } from "./net";
import type { Job } from "./types";
let worker: Worker | null = null;
let active: string | null = null;
const urls = new Map<string, string>();
async function cleanup(id: string) {
  const url = urls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    urls.delete(id);
  }
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(id, { recursive: true }).catch(() => {});
}
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg.target !== "offscreen") return;
  if (msg.type === "ping") {
    respond({ ok: true });
    return;
  }
  if (msg.type === "inspect") {
    inspect(msg.url, msg.kind).then(respond, (e) =>
      respond({ error: humanError(e), videos: [], audios: [] }),
    );
    return true;
  }
  if (msg.type === "cleanup") {
    void cleanup(msg.id).then(() => respond({ ok: true }));
    return true;
  }
  if (msg.type === "reset") {
    void (async () => {
      const root = await navigator.storage.getDirectory();
      for await (const [name] of (root as any).entries())
        await root.removeEntry(name, { recursive: true });
      respond({ ok: true });
    })();
    return true;
  }
  if (msg.type === "cancel") {
    if (active === msg.id) worker?.postMessage({ type: "cancel" });
    respond({ ok: true });
    return;
  }
  if (msg.type === "run") {
    if (active) {
      respond({ error: "已有任务正在执行" });
      return;
    }
    const job: Job = msg.job;
    active = job.id;
    worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = async (e) => {
      const data = e.data;
      if (data.type === "ready") {
        try {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle(job.id);
          const handle = await dir.getFileHandle("output.mp4");
          const url = URL.createObjectURL(await handle.getFile());
          urls.set(job.id, url);
          await chrome.runtime.sendMessage({
            type: "engine-ready",
            id: job.id,
            url,
          });
        } catch (e) {
          await cleanup(job.id);
          await chrome.runtime.sendMessage({
            type: "engine-error",
            id: job.id,
            error: humanError(e),
          });
        } finally {
          worker?.terminate();
          worker = null;
          active = null;
          await chrome.runtime.sendMessage({ type: "engine-idle" });
        }
      } else if (data.type === "error") {
        worker?.terminate();
        worker = null;
        active = null;
        await chrome.runtime.sendMessage({
          ...data,
          type: "engine-error",
          id: job.id,
        });
        await chrome.runtime.sendMessage({ type: "engine-idle" });
      } else
        await chrome.runtime.sendMessage({
          ...data,
          type: "engine-progress",
          id: job.id,
        });
    };
    worker.onerror = async (e) => {
      worker?.terminate();
      worker = null;
      active = null;
      await cleanup(job.id);
      await chrome.runtime.sendMessage({
        type: "engine-error",
        id: job.id,
        error: e.message,
      });
      await chrome.runtime.sendMessage({ type: "engine-idle" });
    };
    worker.postMessage({ type: "run", job });
    respond({ ok: true });
  }
});
// Keep the service worker available while executing, without relying on global-only state.
setInterval(() => {
  if (active) void chrome.runtime.sendMessage({ type: "heartbeat" });
}, 20000);
