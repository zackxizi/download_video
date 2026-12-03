// MAIN-world bridge: match playback metadata to the selected B 站 part
// by video ID and CID, rather than the URL at the moment a request begins.
(() => {
  const event = "video-save:bili-playinfo";
  const nativeFetch = window.fetch.bind(window);
  const page = window as Window & {
    __playinfo__?: unknown;
    __INITIAL_STATE__?: any;
  };
  type Route = { id: string; part: number };
  type Parts = { bvid: string; pages: Map<number, string> };
  type Tracks = { protected: boolean; video: unknown[]; audio: unknown[] };
  const parts = new Map<string, Parts>();
  const tracks = new Map<string, Tracks>();
  const pending = new Map<string, Promise<Tracks | undefined>>();
  const key = (route: Route) => `${route.id}:${route.part}`;
  const route = (): Route | undefined => {
    const id = /^\/video\/(BV[a-z0-9]+|av\d+)\/?$/i.exec(
      location.pathname,
    )?.[1];
    if (!id) return;
    const p = new URL(location.href).searchParams.get("p") || "";
    return { id, part: /^[1-9]\d*$/.test(p) ? Number(p) : 1 };
  };
  const initial = route();
  let seeded = false;
  let emitted: { route: string; tracks: Tracks } | undefined;
  function remember(data: any) {
    if (!/^BV[a-z0-9]+$/i.test(data?.bvid || "") || !Array.isArray(data.pages))
      return;
    const info: Parts = { bvid: data.bvid, pages: new Map() };
    data.pages.forEach((row: any, i: number) => {
      const cid = String(row?.cid ?? "");
      if (/^[1-9]\d*$/.test(cid))
        info.pages.set(Number(row.page) || i + 1, cid);
    });
    if (!info.pages.size) return;
    parts.set(info.bvid, info);
    if (/^[1-9]\d*$/.test(String(data.aid))) parts.set(`av${data.aid}`, info);
    while (parts.size > 30) parts.delete(parts.keys().next().value!);
  }
  function trackKey(current: Route): string | undefined {
    const info = parts.get(current.id);
    const cid = info?.pages.get(current.part);
    return cid && info ? `${info.bvid}:${cid}` : undefined;
  }
  function decode(value: any): Tracks | undefined {
    if (!value || (value.code != null && value.code !== 0)) return;
    const data = value.data ?? value.result ?? value;
    const info = data.video_info ?? data;
    const dash = info.dash;
    const isProtected = [value, data, info, dash].some(
      (x) =>
        x &&
        [x.is_drm, x.isDrm, x.drm_type, x.drmType].some(
          (flag) =>
            flag === true ||
            (typeof flag === "number" && flag > 0) ||
            (typeof flag === "string" &&
              flag !== "" &&
              flag !== "0" &&
              flag !== "false"),
        ),
    );
    const pick = (list: unknown) =>
      Array.isArray(list)
        ? list.slice(0, 40).map((t) => ({
            id: t?.id,
            url: t?.baseUrl ?? t?.base_url,
            backups: t?.backupUrl ?? t?.backup_url,
            height: t?.height,
            bandwidth: t?.bandwidth,
            codecs: t?.codecs,
          }))
        : [];
    if (!dash && !isProtected) return;
    const video = pick(dash?.video),
      audio = pick(dash?.audio);
    if (!isProtected && (!video.length || !audio.length)) return;
    return { protected: isProtected, video, audio };
  }
  function store(id: string, value: Tracks) {
    if (tracks.get(id)?.protected && !value.protected) return;
    tracks.delete(id);
    tracks.set(id, value);
    while (tracks.size > 24) tracks.delete(tracks.keys().next().value!);
  }
  function known(current: Route) {
    const id = trackKey(current);
    return id ? tracks.get(id) : undefined;
  }
  function emit(value?: Tracks, scanId?: string) {
    if (value || scanId)
      window.postMessage(
        { type: event, pageUrl: location.href, tracks: value, scanId },
        location.origin,
      );
  }
  function readState() {
    remember(page.__INITIAL_STATE__?.videoData);
    // The document-level preload belongs to the original part only.
    const id = initial && trackKey(initial);
    const active = route();
    if (!seeded && initial && active && key(active) === key(initial) && id) {
      const preloaded = decode(page.__playinfo__);
      if (preloaded) {
        seeded = true;
        if (!tracks.has(id)) store(id, preloaded);
      }
    }
  }
  function scanCached() {
    readState();
    const current = route();
    const value = current && known(current);
    if (!current || !value) {
      emitted = undefined;
      return;
    }
    if (emitted?.route === key(current) && emitted.tracks === value) return;
    emitted = { route: key(current), tracks: value };
    emit(value);
  }
  function playurl(value: string): URL | undefined {
    try {
      const u = new URL(value, location.href);
      if (
        u.origin === "https://api.bilibili.com" &&
        /^\/x\/player\/(?:wbi\/)?playurl\/?$/.test(u.pathname)
      )
        return u;
    } catch {}
  }
  function accept(url: URL, payload: unknown) {
    const value = decode(payload);
    if (!value) return;
    readState();
    const aid = url.searchParams.get("avid") || url.searchParams.get("aid");
    const bvid = url.searchParams.get("bvid") || parts.get(`av${aid}`)?.bvid;
    const cid = url.searchParams.get("cid");
    if (
      !bvid ||
      !/^BV[a-z0-9]+$/i.test(bvid) ||
      !cid ||
      !/^[1-9]\d*$/.test(cid)
    )
      return;
    const id = `${bvid}:${cid}`;
    store(id, value);
    const current = route();
    if (current && trackKey(current) === id) scanCached();
  }
  window.fetch = new Proxy(window.fetch, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, thisArg, args) as Promise<Response>;
      void result
        .then((response) => {
          const url = response.ok && playurl(response.url);
          if (url)
            void response
              .clone()
              .json()
              .then((value) => accept(url, value))
              .catch(() => {});
        })
        .catch(() => {});
      return result;
    },
  });
  const requests = new WeakSet<XMLHttpRequest>();
  XMLHttpRequest.prototype.open = new Proxy(XMLHttpRequest.prototype.open, {
    apply(target, xhr: XMLHttpRequest, args) {
      const result = Reflect.apply(target, xhr, args);
      if (playurl(String(args[1]))) requests.add(xhr);
      else requests.delete(xhr);
      return result;
    },
  });
  XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
    apply(target, xhr: XMLHttpRequest, args) {
      if (requests.has(xhr))
        xhr.addEventListener(
          "load",
          () => {
            try {
              const url =
                xhr.status >= 200 &&
                xhr.status < 300 &&
                playurl(xhr.responseURL);
              if (url)
                accept(
                  url,
                  xhr.responseType === "json"
                    ? xhr.response
                    : JSON.parse(xhr.responseText),
                );
            } catch {}
          },
          { once: true },
        );
      return Reflect.apply(target, xhr, args);
    },
  });
  async function refresh(current: Route): Promise<Tracks | undefined> {
    const name = key(current);
    const existing = pending.get(name);
    if (existing) return existing;
    const operation = (async () => {
      readState();
      const cached = known(current);
      if (cached) return cached;
      const signal = AbortSignal.timeout(7000);
      async function get(path: string, params: Record<string, string>) {
        const url = new URL(path, "https://api.bilibili.com");
        url.search = new URLSearchParams(params).toString();
        const r = await nativeFetch(url, { credentials: "include", signal });
        if (r.ok) return r.json();
      }
      if (!trackKey(current)) {
        const result = await get(
          "/x/web-interface/view",
          current.id.startsWith("av")
            ? { aid: current.id.slice(2) }
            : { bvid: current.id },
        );
        if (result?.code === 0) remember(result.data);
      }
      const info = parts.get(current.id),
        cid = info?.pages.get(current.part);
      if (!info || !cid) return;
      const found = known(current);
      if (found) return found;
      const value = decode(
        await get("/x/player/playurl", {
          bvid: info.bvid,
          cid,
          fnval: "4048",
          qn: "80",
          fnver: "0",
          fourk: "1",
        }),
      );
      const id = `${info.bvid}:${cid}`;
      if (value && !tracks.has(id)) store(id, value);
      return tracks.get(id);
    })()
      .catch(() => undefined)
      .finally(() => pending.delete(name));
    pending.set(name, operation);
    return operation;
  }
  document.addEventListener("video-save:bili-scan", (event) => {
    const scanId = (event as CustomEvent<string>).detail;
    const current = route();
    if (!current || !scanId) {
      emitted = undefined;
      scanCached();
      return;
    }
    void refresh(current).then((value) => {
      const active = route();
      if (active && key(active) === key(current)) emit(value, scanId);
      else emit(undefined, scanId);
    });
  });
  (
    window as Window & { navigation?: EventTarget }
  ).navigation?.addEventListener("currententrychange", scanCached);
  window.addEventListener("popstate", scanCached);
  document.addEventListener("DOMContentLoaded", scanCached, { once: true });
  const timer = setInterval(scanCached, 400);
  setTimeout(() => clearInterval(timer), 4000);
  scanCached();
})();
