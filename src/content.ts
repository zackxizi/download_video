(() => {
  const bili =
    location.origin === "https://www.bilibili.com" &&
    location.pathname.startsWith("/video/");
  const scans = new Map<string, (found: boolean) => void>();
  if (bili)
    window.addEventListener("message", (event) => {
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        event.data?.type !== "video-save:bili-playinfo" ||
        event.data.pageUrl !== location.href
      )
        return;
      const done = scans.get(event.data.scanId);
      if (!event.data.tracks) {
        done?.(false);
        return;
      }
      void chrome.runtime
        .sendMessage({
          type: "bili-found",
          url: location.href,
          title: document.title,
          poster:
            document.querySelector<HTMLVideoElement>("video")?.poster ||
            document.querySelector<HTMLMetaElement>('meta[property="og:image"]')
              ?.content,
          pageUrl: location.href,
          tracks: event.data.tracks,
        })
        .then(
          (result) => done?.(!!result?.ok),
          () => done?.(false),
        );
    });
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout>;
  function scan() {
    const updates: Promise<unknown>[] = [];
    document.querySelectorAll("video,video source").forEach((el) => {
      const video = el as HTMLVideoElement;
      const url = video.currentSrc || video.src;
      if (!url || seen.has(url)) return;
      seen.add(url);
      updates.push(
        chrome.runtime.sendMessage({
          type: "found",
          url,
          title: document.title,
          poster:
            (el instanceof HTMLVideoElement
              ? el
              : (el.parentElement as HTMLVideoElement)
            )?.poster ||
            document.querySelector<HTMLMetaElement>('meta[property="og:image"]')
              ?.content,
          pageUrl: location.href,
        }),
      );
    });
    return Promise.allSettled(updates);
  }
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(scan, 250);
  });
  observer.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"],
  });
  document.addEventListener("loadedmetadata", scan, true);
  document.addEventListener("play", scan, true);
  document.addEventListener(
    "encrypted",
    (event) => {
      const video = event.target as HTMLVideoElement;
      void chrome.runtime
        .sendMessage({ type: "protected", url: video.currentSrc || video.src })
        .catch(() => {});
    },
    true,
  );
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg.type !== "scan") return;
    seen.clear();
    const updates = scan();
    if (!bili || window !== window.top) {
      void updates.then(() => respond({ ok: true }));
      return true;
    }
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => finish(false), 8500);
    function finish(found: boolean) {
      if (!scans.delete(id)) return;
      clearTimeout(timeout);
      void updates.then(() => respond({ ok: found }));
    }
    scans.set(id, finish);
    document.dispatchEvent(
      new CustomEvent("video-save:bili-scan", { detail: id }),
    );
    return true;
  });
  if (bili) document.dispatchEvent(new Event("video-save:bili-scan"));
  scan();
})();
