export type Kind = "file" | "hls" | "dash" | "blob" | "bilibili";
export interface Media {
  id: string;
  tabId: number;
  url: string;
  title: string;
  poster?: string;
  pageUrl?: string;
  kind: Kind;
  protected?: boolean;
  inspection?: Inspection;
}
export interface Choice {
  id: string;
  label: string;
  url?: string;
  audioGroup?: string;
  default?: boolean;
  segments?: Segment[];
}
export interface Segment {
  url: string;
  range?: string;
  backups?: string[];
}
export interface Inspection {
  videos: Choice[];
  audios: Choice[];
  error?: string;
}
export interface Job {
  id: string;
  media: Media;
  filename: string;
  video?: Choice;
  audio?: Choice;
  state:
    | "queued"
    | "running"
    | "saving"
    | "complete"
    | "failed"
    | "cancelled"
    | "interrupted";
  progress: number;
  phase: string;
  error?: string;
  downloadId?: number;
}
export function classify(url: string, mime = ""): Kind | null {
  if (url.startsWith("blob:")) return "blob";
  if (!/^https?:\/\//i.test(url)) return null;
  const path = new URL(url).pathname.toLowerCase();
  if (/\.m3u8$/.test(path) || /mpegurl/i.test(mime)) return "hls";
  if (/\.mpd$/.test(path) || /dash\+xml/i.test(mime)) return "dash";
  if (/(?:^|\/)(?:init|[^/]+-init)(?:[._-]|$)/i.test(path)) return null;
  if (/\.(ts|m4s|aac|m4a)$/.test(path) || /mp2t/i.test(mime)) return null;
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(path) || /^video\/(?!mp2t)/i.test(mime))
    return "file";
  return null;
}
export function filename(value: string) {
  return (
    (value
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/[. ]+$/g, "")
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .slice(0, 160) || "视频") + ".mp4"
  );
}
