import type { Choice, Inspection } from "./types";

export function biliPage(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.origin !== "https://www.bilibili.com") return;
    const match = /^\/video\/(BV[a-z0-9]+|av\d+)\/?$/i.exec(url.pathname);
    if (!match) return;
    const p = url.searchParams.get("p");
    return `https://www.bilibili.com/video/${match[1]}/${p && /^[1-9]\d*$/.test(p) && p !== "1" ? `?p=${p}` : ""}`;
  } catch {
    return;
  }
}

export function biliTrackUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1800) return;
  try {
    const u = new URL(value.startsWith("//") ? "https:" + value : value);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      !/(^|\.)(bilivideo\.com|bilivideo\.cn|biliapi\.net)$/.test(u.hostname) ||
      !/\.(m4s|mp4)$/i.test(u.pathname)
    )
      return;
    u.hash = "";
    return u.href;
  } catch {
    return;
  }
}

export function biliInspection(value: unknown): Inspection | undefined {
  if (!value || typeof value !== "object") return;
  const data = value as Record<string, unknown>;
  if (data.protected === true)
    return {
      videos: [],
      audios: [],
      error: "B 站返回了受保护的视频，无法下载",
    };
  const choices = (raw: unknown, audio: boolean): Choice[] => {
    if (!Array.isArray(raw)) return [];
    const result: Choice[] = [];
    const seen = new Set<string>();
    const rows = raw
      .slice(0, 40)
      .filter((item) => item && typeof item === "object");
    rows.sort((a, b) =>
      audio
        ? (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)
        : (Number(b.height) || 0) - (Number(a.height) || 0) ||
          (Number(b.id) || 0) - (Number(a.id) || 0) ||
          Number(String(b.codecs).startsWith("avc")) -
            Number(String(a.codecs).startsWith("avc")) ||
          (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0),
    );
    for (const track of rows) {
      const urls = [
        ...new Set(
          [
            track.url,
            ...(Array.isArray(track.backups) ? track.backups.slice(0, 3) : []),
          ]
            .map(biliTrackUrl)
            .filter((x): x is string => !!x),
        ),
      ];
      if (!urls.length) continue;
      const codec = String(track.codecs ?? "")
        .slice(0, 25)
        .replace(/[^\w.\-]/g, "");
      const id = `${Number(track.id) || 0}:${codec}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const rate = Math.round(Number(track.bandwidth) / 1000);
      const height = Number(track.height);
      const label = [
        audio
          ? "音频"
          : height > 0 && height < 10000
            ? `${height}p`
            : "原始清晰度",
        codec,
        rate > 0 && rate < 1000000 ? `${rate} kbps` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      result.push({
        id,
        label,
        default: !result.length,
        segments: [{ url: urls[0], backups: urls.slice(1) }],
      });
    }
    return result;
  };
  const videos = choices(data.video, false);
  const audios = choices(data.audio, true);
  return videos.length && audios.length ? { videos, audios } : undefined;
}
