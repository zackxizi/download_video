document.querySelector("#dynamic").onclick = () => {
  const video = document.createElement("video");
  video.controls = true;
  video.src = "/media/sample.mp4?dynamic=1";
  document.querySelector("#mount").append(video);
};
for (const [path, title] of [
  ["master.m3u8", "HLS 多清晰度"],
  ["separate.m3u8", "HLS 独立音轨 / fMP4"],
  ["encrypted.m3u8", "HLS AES-128"],
  ["range.m3u8", "HLS 字节范围"],
  ["sample.mpd", "DASH 时间轴"],
  ["list.mpd", "DASH SegmentList"],
  ["duration.mpd", "DASH 固定时长"],
  ["sample.webm", "WebM 无损封装"],
]) {
  const b = document.createElement("button");
  b.textContent = title + "：触发请求";
  b.onclick = () => fetch("/media/" + path).then((r) => r.arrayBuffer());
  document.querySelector("#streams").append(b);
}
for (const path of ["forbidden", "expired", "retry.mp4", "no-range"]) {
  const b = document.createElement("button");
  b.textContent = path;
  b.onclick = () => fetch("/" + path).then((r) => r.arrayBuffer());
  document.querySelector("#errors").append(b);
}
