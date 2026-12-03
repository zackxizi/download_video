import type { Choice, Inspection, Segment } from "./types";
import { request } from "./net";
const absolute = (value: string, base: string) => new URL(value, base).href;
export function attrs(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([\w-]+)=("[^"]*"|[^,]*)/g))
    out[m[1]] = m[2].replace(/^"|"$/g, "");
  return out;
}
export function validateHls(text: string) {
  if (!text.trimStart().startsWith("#EXTM3U"))
    throw new Error("不是有效的 HLS 清单");
  if (!text.includes("#EXT-X-ENDLIST") && !text.includes("#EXT-X-STREAM-INF"))
    throw new Error("直播或尚未结束的 HLS 暂不支持");
  for (const line of text.split(/\r?\n/))
    if (
      line.startsWith("#EXT-X-KEY:") ||
      line.startsWith("#EXT-X-SESSION-KEY:")
    ) {
      const a = attrs(line);
      if (
        a.METHOD !== "NONE" &&
        (a.METHOD !== "AES-128" || (a.KEYFORMAT && a.KEYFORMAT !== "identity"))
      )
        throw new Error("受保护或不支持的加密方式，无法下载");
    }
}
export function parseHls(text: string, base: string): Inspection {
  validateHls(text);
  const lines = text.split(/\r?\n/).map((x) => x.trim());
  const videos: Choice[] = [],
    audios: Choice[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const a = attrs(line);
    if (line.startsWith("#EXT-X-MEDIA:") && a.TYPE === "AUDIO" && a.URI)
      audios.push({
        id: String(audios.length),
        label: a.NAME || a.LANGUAGE || "音轨",
        url: absolute(a.URI, base),
        audioGroup: a["GROUP-ID"],
        default: a.DEFAULT === "YES",
      });
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const path = lines.slice(i + 1).find((x) => x && !x.startsWith("#"));
      if (!path) throw new Error("HLS 缺少分片清单地址");
      videos.push({
        id: String(videos.length),
        label: `${a.RESOLUTION || "自动"} · ${Math.round(Number(a.BANDWIDTH || 0) / 1000)} kbps`,
        url: absolute(path, base),
        audioGroup: a.AUDIO,
      });
    }
  }
  videos.sort(
    (a, b) =>
      Number(b.label.split(" · ")[1]?.split(" ")[0] || 0) -
      Number(a.label.split(" · ")[1]?.split(" ")[0] || 0),
  );
  if (!videos.length) videos.push({ id: "0", label: "原始清晰度", url: base });
  return { videos, audios };
}
function children(el: Element, name: string) {
  return Array.from(el.children).filter((x) => x.localName === name);
}
function first(el: Element, name: string) {
  return children(el, name)[0];
}
function duration(s: string | null): number {
  if (!s) return 0;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S)?$/.exec(s);
  return m
    ? Number(m[1] || 0) * 86400 +
        Number(m[2] || 0) * 3600 +
        Number(m[3] || 0) * 60 +
        Number(m[4] || 0)
    : 0;
}
export function parseDash(text: string, url: string): Inspection {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  const mpd = doc.documentElement;
  if (mpd.localName !== "MPD" || doc.querySelector("parsererror"))
    throw new Error("DASH 清单格式无效");
  if (mpd.getAttribute("type") === "dynamic")
    throw new Error("DASH 直播暂不支持");
  if (doc.getElementsByTagNameNS("*", "ContentProtection").length)
    throw new Error("DRM/加密 DASH 暂不支持");
  const periods = children(mpd, "Period");
  if (periods.length !== 1) throw new Error("仅支持单 Period DASH");
  const period = periods[0];
  if (Number(duration(period.getAttribute("start"))) !== 0)
    throw new Error("非零起点 Period 暂不支持");
  const seconds =
    duration(period.getAttribute("duration")) ||
    duration(mpd.getAttribute("mediaPresentationDuration"));
  const videos: Choice[] = [],
    audios: Choice[] = [];
  for (const adaptation of children(period, "AdaptationSet"))
    for (const rep of children(adaptation, "Representation")) {
      let base = url;
      for (const el of [mpd, period, adaptation, rep]) {
        const b = first(el, "BaseURL");
        if (b?.textContent) base = absolute(b.textContent.trim(), base);
      }
      const mime =
        rep.getAttribute("mimeType") ||
        adaptation.getAttribute("mimeType") ||
        "";
      const type =
        rep.getAttribute("contentType") ||
        adaptation.getAttribute("contentType") ||
        mime.split("/")[0];
      if (!["video", "audio"].includes(type)) continue;
      if (mime && !mime.includes("mp4"))
        throw new Error("首版 DASH 仅支持 fMP4");
      const id =
        rep.getAttribute("id") || String(videos.length + audios.length);
      const bandwidth = rep.getAttribute("bandwidth") || "0";
      const chain = [rep, adaptation, period];
      const list = chain.map((x) => first(x, "SegmentList")).find(Boolean);
      const templates = chain
        .map((x) => first(x, "SegmentTemplate"))
        .filter((x): x is Element => !!x);
      const segments: Segment[] = [];
      const replace = (s: string, n: number, t: number) =>
        s
          .replace(/\$\$/g, "\u0000")
          .replace(
            /\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g,
            (_, key, pad) =>
              String(
                (
                  {
                    RepresentationID: id,
                    Bandwidth: bandwidth,
                    Number: n,
                    Time: t,
                  } as Record<string, string | number>
                )[key],
              ).padStart(Number(pad || 0), "0"),
          )
          .replace(/\u0000/g, "$");
      if (list) {
        const init = first(list, "Initialization");
        if (!init) throw new Error("DASH 缺少初始化分片");
        segments.push({
          url: absolute(init.getAttribute("sourceURL") || base, base),
          range: init.getAttribute("range") || undefined,
        });
        for (const s of children(list, "SegmentURL"))
          segments.push({
            url: absolute(s.getAttribute("media") || base, base),
            range: s.getAttribute("mediaRange") || undefined,
          });
      } else if (templates.length) {
        const attr = (name: string) =>
          templates.map((x) => x.getAttribute(name)).find((x) => x !== null) ||
          "";
        if (Number(attr("presentationTimeOffset") || 0) !== 0)
          throw new Error("非零 presentationTimeOffset 暂不支持");
        const media = attr("media"),
          init = attr("initialization"),
          scale = Number(attr("timescale") || 1);
        let n = Number(attr("startNumber") || 1);
        if (!media || !init || scale <= 0)
          throw new Error("DASH 分片模板不完整");
        segments.push({ url: absolute(replace(init, n, 0), base) });
        const timeline = templates
          .map((x) => first(x, "SegmentTimeline"))
          .find(Boolean);
        if (timeline) {
          let time = 0;
          const entries = children(timeline, "S");
          for (let i = 0; i < entries.length; i++) {
            const s = entries[i];
            if (s.hasAttribute("t")) time = Number(s.getAttribute("t"));
            const d = Number(s.getAttribute("d"));
            let r = Number(s.getAttribute("r") || 0);
            if (d <= 0) throw new Error("DASH 时间轴无效");
            if (r === -1) {
              const end = entries[i + 1]?.getAttribute("t");
              const bound =
                end !== null && end !== undefined
                  ? Number(end)
                  : seconds * scale;
              if (bound <= time) throw new Error("DASH 无法确定分片数量");
              r = Math.ceil((bound - time) / d) - 1;
            }
            if (r < 0 || r > 100000) throw new Error("DASH 时间轴超出支持范围");
            for (let j = 0; j <= r; j++) {
              segments.push({ url: absolute(replace(media, n++, time), base) });
              time += d;
            }
          }
        } else {
          const d = Number(attr("duration"));
          if (d <= 0 || seconds <= 0) throw new Error("DASH 缺少可计算的时长");
          const count = Math.ceil((seconds * scale) / d);
          if (count > 100000) throw new Error("DASH 分片过多");
          for (let j = 0; j < count; j++)
            segments.push({ url: absolute(replace(media, n++, j * d), base) });
        }
      } else
        throw new Error(
          "DASH 寻址方式暂不支持（需要 SegmentTemplate 或 SegmentList）",
        );
      if (segments.length < 2) throw new Error("DASH 缺少媒体分片");
      const choice: Choice = {
        id,
        label:
          type === "video"
            ? `${rep.getAttribute("height") || "?"}p · ${Math.round(Number(bandwidth) / 1000)} kbps`
            : `${adaptation.getAttribute("lang") || "默认音轨"} · ${Math.round(Number(bandwidth) / 1000)} kbps`,
        segments,
        default: audios.length === 0,
      };
      (type === "video" ? videos : audios).push(choice);
    }
  videos.sort((a, b) => parseInt(b.label) - parseInt(a.label));
  if (!videos.length) throw new Error("DASH 未找到视频轨");
  return { videos, audios };
}
export async function inspect(url: string, kind: string): Promise<Inspection> {
  if (kind === "blob")
    throw new Error("这是浏览器内部地址，请播放视频或刷新页面以捕获底层请求");
  if (kind === "file")
    return { videos: [{ id: "0", label: "原始清晰度", url }], audios: [] };
  const response = await request(url);
  const text = await response.text();
  return kind === "hls"
    ? parseHls(text, response.url)
    : parseDash(text, response.url);
}
